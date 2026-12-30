//! GPU orthographic Card Capture (`kernel.sc.card_capture`) and persistent atlas copy
//! (`kernel.sc.card_copy`, SurfaceCacheCardCopy) for `WgpuKernelExecutor`.
//!
//! Runs inside `PHYS_PREPARE_SURFACE_CACHE` (`0x9d`) only when `surface_cache.pending_captures()`
//! is non-empty (0 GPU passes on steady-state frames).

use super::executor_types::{
    BINDING_KIND_SCENE_SC_ALBEDO_ATLAS, BINDING_KIND_SCENE_SC_CARDS,
    BINDING_KIND_SCENE_SC_CARD_PAGES, BINDING_KIND_SCENE_SC_DEPTH_ATLAS,
    BINDING_KIND_SCENE_SC_DIRECT_ATLAS, BINDING_KIND_SCENE_SC_DIRECT_STORAGE,
    BINDING_KIND_SCENE_SC_EMISSIVE_ATLAS, BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED,
    BINDING_KIND_SCENE_SC_FEEDBACK_RAW, BINDING_KIND_SCENE_SC_FINAL_ATLAS,
    BINDING_KIND_SCENE_SC_FINAL_STORAGE, BINDING_KIND_SCENE_SC_INDIRECT_ATLAS,
    BINDING_KIND_SCENE_SC_INDIRECT_STORAGE, BINDING_KIND_SCENE_SC_MESH_CARDS,
    BINDING_KIND_SCENE_SC_NORMAL_ATLAS, BINDING_KIND_SCENE_SC_PAGE_STATE,
    BINDING_KIND_SCENE_SC_PAGE_TABLE, BINDING_KIND_SCENE_SC_PARAMS,
    BINDING_KIND_SCENE_SC_TILE_SHADOW_DS,
};
use super::{create_traceable_buffer, WgpuKernelExecutor};
use crate::surface_cache::{PendingCardCapture, SurfaceCacheAtlases, SC_CAPTURE_ATLAS_SIZE};
use crate::types::NativeVertexAttribute;
use forgeax_render_kernel_core::planner::TEMP_TEXTURE_TAG_BIT;
use forgeax_render_kernel_core::pso::{
    PsoKey, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_GBUFFER, VERTEX_LAYOUT_ID_SKINNED_DEPTH_24,
    VERTEX_LAYOUT_ID_SKINNED_PACKED_36, VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40,
    VIEW_UNIFORM_SLOT_STRIDE,
};
use std::num::NonZeroU64;

const CAP_COLOR_FORMATS: [wgpu::TextureFormat; 3] = [
    wgpu::TextureFormat::Rgba8Unorm,
    wgpu::TextureFormat::Rgba8Unorm,
    wgpu::TextureFormat::Rgba16Float,
];
const CAP_DEPTH_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
const KERNEL_VIEW_FLAG_IS_ORTHO: u32 = 32_768;
const COPY_QUAD_STRIDE_BYTES: usize = 64; // 4 x vec4<f32>
const RESAMPLE_QUAD_STRIDE_BYTES: usize = 48; // 3 x vec4<f32>
const RESAMPLE_SOURCE_STRIDE_BYTES: usize = 32; // 2 x vec4<f32>
const BC_BLOCKS_PER_ROW: u32 = SC_CAPTURE_ATLAS_SIZE / 4; // 128 blocks -> 2048 B/row (256B aligned)
const BC_BUF_BYTES: u64 = (BC_BLOCKS_PER_ROW as u64) * (BC_BLOCKS_PER_ROW as u64) * 16;
/// Synthetic 24-bit shader ID base for runtime-specialized skinned card capture variants.
const SC_SKINNED_SHADER_ID_BASE: u32 = 0x00FE_0000;

const CARD_DECODE_TANGENT_FRAME32_WGSL: &str = r#"
struct CardDecodedFrame {
  n: vec3<f32>,
  t: vec4<f32>,
};

fn decode_card_tangent_frame32(word: u32) -> CardDecodedFrame {
  let qu = f32(word & 2047u) * (2.0 / 2047.0) - 1.0;
  let qv = f32((word >> 11u) & 2047u) * (2.0 / 2047.0) - 1.0;
  var nx = qu;
  var ny = qv;
  let nz = 1.0 - abs(nx) - abs(ny);
  let fold = max(-nz, 0.0);
  nx += select(fold, -fold, nx >= 0.0);
  ny += select(fold, -fold, ny >= 0.0);
  let n = normalize(vec3<f32>(nx, ny, nz));
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let b1 = vec3<f32>(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let b2 = vec3<f32>(b, sign_z + n.y * n.y * a, -n.y);
  let diamond = f32((word >> 22u) & 511u) * (1.0 / 512.0);
  var tx = 0.0;
  var ty = 0.0;
  if (diamond < 0.5) {
    tx = 1.0 - 4.0 * diamond;
    ty = 1.0 - abs(tx);
  } else {
    tx = 4.0 * diamond - 3.0;
    ty = -(1.0 - abs(tx));
  }
  let t = normalize(b1 * tx + b2 * ty);
  let h = select(1.0, -1.0, (word & 0x80000000u) != 0u);
  return CardDecodedFrame(n, vec4<f32>(t, h));
}
"#;

/// Specializes a standard 4-BGL card-capture WGSL program (`WGSL_KERNEL_4BGL_CARD_CAPTURE`)
/// to evaluate GPU skeletal skinning from `@group(2) @binding(4) s_skin_joints` (already bound
/// in `Scene4BglState::mesh_scene_bind_group`), supporting both interleaved `LEGACY_SKINNED_80`
/// (`vec4<f32>` joints) and packed split-stream `SKINNED_PACKED_36/40` (`vec4<u32>` joints +
/// optional `@location(14)` packed tangent frame).
pub(crate) fn specialize_card_capture_wgsl_for_skinning(
    base_code: &str,
    joints_is_u32: bool,
    uses_packed_frame14: bool,
) -> Option<String> {
    if base_code.contains("s_skin_joints") {
        return Some(base_code.to_owned());
    }
    const OBJ_ANCHOR: &str = "let obj = s_objects[s_instance_rows[inst]];";
    const INST_ANCHOR: &str = "@builtin(instance_index) inst: u32,";
    if !base_code.contains(OBJ_ANCHOR) || !base_code.contains(INST_ANCHOR) {
        return None;
    }

    let mut code = base_code.to_owned();
    // 1. Declare `@group(2) @binding(4) s_skin_joints`.
    let skin_binding = "@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;\n";
    if let Some(pos) = code.find("@group(2) @binding(5)") {
        code.insert_str(pos, skin_binding);
    } else if let Some(pos) = code.find("@group(3) @binding(0)") {
        code.insert_str(pos, skin_binding);
    } else {
        return None;
    }

    // 2. Optionally decode `@location(14) packed_frame: u32` for packed split-stream skinned meshes.
    if uses_packed_frame14 {
        let vs_out_pos = code.find("struct VsOut")?;
        code.insert_str(vs_out_pos, CARD_DECODE_TANGENT_FRAME32_WGSL);
        if code.contains("@location(1) normal: vec3<f32>,") {
            code = code.replacen(
                "@location(1) normal: vec3<f32>,",
                "@location(14) packed_frame: u32,",
                1,
            );
            code = code.replacen("  @location(3) tangent: vec4<f32>,\n", "", 1);
            code = code.replacen("@location(3) tangent: vec4<f32>,", "", 1);
        }
    }

    // 3. Inject `@location(4) joints` and `@location(5) weights` vertex inputs.
    let joint_inputs = if joints_is_u32 {
        "@location(4) joints: vec4<u32>,\n  @location(5) weights: vec4<f32>,\n  @builtin(instance_index) inst: u32,"
    } else {
        "@location(4) joints: vec4<f32>,\n  @location(5) weights: vec4<f32>,\n  @builtin(instance_index) inst: u32,"
    };
    code = code.replacen(INST_ANCHOR, joint_inputs, 1);

    // 4. Inject bounds-safe LBS skinning matrix computation (local & world-space joint support)
    //    and replace vertex-stage `obj.world` transforms with `skin_mat`.
    let (jx, jy, jz, jw) = if joints_is_u32 {
        ("joints.x", "joints.y", "joints.z", "joints.w")
    } else {
        (
            "u32(joints.x + 0.5)",
            "u32(joints.y + 0.5)",
            "u32(joints.z + 0.5)",
            "u32(joints.w + 0.5)",
        )
    };
    let decode_prefix = if uses_packed_frame14 {
        "  let _card_df = decode_card_tangent_frame32(packed_frame);\n  let normal = _card_df.n;\n  let tangent = _card_df.t;\n  "
    } else {
        ""
    };
    let skin_body = format!(
        "{decode_prefix}{OBJ_ANCHOR}
  let _sc_slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  let _sc_j_len = arrayLength(&s_skin_joints);
  if (_sc_slot_raw > 0u && _sc_j_len > 0u) {{
    let _sc_base_j = _sc_slot_raw - 1u;
    let _sc_max_j = _sc_j_len - 1u;
    let _sc_ja = s_skin_joints[min(_sc_base_j + {jx}, _sc_max_j)];
    let _sc_jb = s_skin_joints[min(_sc_base_j + {jy}, _sc_max_j)];
    let _sc_jc = s_skin_joints[min(_sc_base_j + {jz}, _sc_max_j)];
    let _sc_jd = s_skin_joints[min(_sc_base_j + {jw}, _sc_max_j)];
    let _sc_blended = _sc_ja * weights.x + _sc_jb * weights.y + _sc_jc * weights.z + _sc_jd * weights.w;
    if (obj.params1.z > 0.5) {{
      let _sc_blended_aff = mat4x4<f32>(
        vec4<f32>(_sc_blended[0].xyz, 0.0), vec4<f32>(_sc_blended[1].xyz, 0.0),
        vec4<f32>(_sc_blended[2].xyz, 0.0), vec4<f32>(_sc_blended[3].xyz, 1.0));
      skin_mat = obj.world * _sc_blended_aff;
    }} else {{
      let _sc_trans = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(_sc_blended[0].xyz - _sc_trans * _sc_blended[0].w, 0.0),
        vec4<f32>(_sc_blended[1].xyz - _sc_trans * _sc_blended[1].w, 0.0),
        vec4<f32>(_sc_blended[2].xyz - _sc_trans * _sc_blended[2].w, 0.0),
        vec4<f32>(_sc_blended[3].xyz + _sc_trans * (1.0 - _sc_blended[3].w), 1.0));
    }}
  }}"
    );

    let obj_pos = code.find(OBJ_ANCHOR)?;
    let after_obj = obj_pos + OBJ_ANCHOR.len();
    let tail_rel_ret = code[after_obj..].find("return out;")?;
    let ret_end = after_obj + tail_rel_ret + "return out;".len();
    let replaced_vs_tail = code[after_obj..ret_end].replace("obj.world", "skin_mat");
    let mut out = String::with_capacity(code.len() + skin_body.len() + 64);
    out.push_str(&code[..obj_pos]);
    out.push_str(&skin_body);
    out.push_str(&replaced_vs_tail);
    out.push_str(&code[ret_end..]);
    Some(out)
}

const SURFACE_CACHE_CARD_COPY_WGSL: &str = r#"
struct CardCopyQuad {
  dst_ndc: vec4<f32>,    // [x0, y0, x1, y1] in NDC [-1, 1]
  src_px: vec4<f32>,     // [x0, y0, w, h] in capture atlas texels
  src_bounds: vec4<f32>, // [x0, y0, x1, y1] integer clamp bounds
  flags: vec4<f32>,      // x = has_resample (1.0 when cap_direct/cap_indirect populated)
};

@group(0) @binding(0) var t_cap_albedo: texture_2d<f32>;
@group(0) @binding(1) var t_cap_normal: texture_2d<f32>;
@group(0) @binding(2) var t_cap_emissive: texture_2d<f32>;
@group(0) @binding(3) var t_cap_depth: texture_depth_2d;
@group(0) @binding(4) var<storage, read> s_quads: array<CardCopyQuad>;
@group(0) @binding(5) var t_cap_direct: texture_2d<f32>;
@group(0) @binding(6) var t_cap_indirect: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) src_px: vec2<f32>,
  @location(1) @interpolate(flat) src_bounds: vec4<f32>,
  @location(2) @interpolate(flat) has_resample: f32,
};

struct FsOut {
  @location(0) depth_out: vec4<f32>,
  @location(1) albedo_out: vec4<f32>,
  @location(2) normal_out: vec4<f32>,
  @location(3) emissive_out: vec4<f32>,
};

struct FsLightingOut {
  @location(0) direct_out: vec4<f32>,
  @location(1) indirect_out: vec4<f32>,
  @location(2) final_out: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  let q = s_quads[ii];
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
  );
  let uv = corners[vi % 6u];
  let ndc_x = mix(q.dst_ndc.x, q.dst_ndc.z, uv.x);
  let ndc_y = mix(q.dst_ndc.w, q.dst_ndc.y, uv.y);
  var out: VsOut;
  out.pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  out.src_px = q.src_px.xy + uv * q.src_px.zw;
  out.src_bounds = q.src_bounds;
  out.has_resample = q.flags.x;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  let lo = vec2<i32>(in.src_bounds.xy);
  let hi = max(lo, vec2<i32>(in.src_bounds.zw) - vec2<i32>(1, 1));
  let coord = clamp(vec2<i32>(floor(in.src_px)), lo, hi);
  let albedo = textureLoad(t_cap_albedo, coord, 0);
  let normal = textureLoad(t_cap_normal, coord, 0);
  let emissive = textureLoad(t_cap_emissive, coord, 0);
  let hw_depth = textureLoad(t_cap_depth, coord, 0);
  let valid = normal.w > 0.5;
  let linear_depth = select(1.0, clamp(1.0 - hw_depth, 0.0, 0.999), valid);
  var out: FsOut;
  out.depth_out = vec4<f32>(linear_depth, 0.0, 0.0, 1.0);
  out.albedo_out = select(vec4<f32>(0.0, 0.0, 0.0, 0.0), vec4<f32>(albedo.rgb, 1.0), valid);
  out.normal_out = select(vec4<f32>(0.5, 0.5, 0.0, 0.0), vec4<f32>(normal.xy, 0.0, 0.0), valid);
  out.emissive_out = select(
    vec4<f32>(0.0, 0.0, 0.0, 0.0),
    vec4<f32>(max(emissive.rgb, vec3<f32>(0.0)), 1.0),
    valid,
  );
  return out;
}

@fragment
fn fs_copy_depth(in: VsOut) -> @location(0) vec4<f32> {
  let lo = vec2<i32>(in.src_bounds.xy);
  let hi = max(lo, vec2<i32>(in.src_bounds.zw) - vec2<i32>(1, 1));
  let coord = clamp(vec2<i32>(floor(in.src_px)), lo, hi);
  let normal = textureLoad(t_cap_normal, coord, 0);
  let hw_depth = textureLoad(t_cap_depth, coord, 0);
  let valid = normal.w > 0.5;
  let linear_depth = select(1.0, clamp(1.0 - hw_depth, 0.0, 0.999), valid);
  return vec4<f32>(linear_depth, 0.0, 0.0, 1.0);
}

@fragment
fn fs_copy_lighting(in: VsOut) -> FsLightingOut {
  let lo = vec2<i32>(in.src_bounds.xy);
  let hi = max(lo, vec2<i32>(in.src_bounds.zw) - vec2<i32>(1, 1));
  let coord = clamp(vec2<i32>(floor(in.src_px)), lo, hi);
  let albedo = textureLoad(t_cap_albedo, coord, 0);
  let normal = textureLoad(t_cap_normal, coord, 0);
  let emissive = textureLoad(t_cap_emissive, coord, 0);
  let valid = normal.w > 0.5;
  let resampled = in.has_resample > 0.5;
  var direct_v = vec3<f32>(0.0);
  var indirect_v = vec3<f32>(0.0);
  if (valid && resampled) {
    direct_v = max(textureLoad(t_cap_direct, coord, 0).rgb, vec3<f32>(0.0));
    indirect_v = max(textureLoad(t_cap_indirect, coord, 0).rgb, vec3<f32>(0.0));
  }
  let emi_v = select(vec3<f32>(0.0), max(emissive.rgb, vec3<f32>(0.0)), valid);
  let lin_alb = albedo.rgb * albedo.rgb;
  let combined_final = select(
    vec3<f32>(0.0),
    (direct_v + indirect_v) * (lin_alb * (1.0 / 3.141592654)) + emi_v,
    valid,
  );
  var out: FsLightingOut;
  out.direct_out = vec4<f32>(direct_v, 1.0);
  out.indirect_out = vec4<f32>(indirect_v, 1.0);
  out.final_out = vec4<f32>(combined_final, 1.0);
  return out;
}
"#;

// SurfaceCacheCardResample: resamples previous persistent direct & indirect atlases into
// transient `cap_direct` / `cap_indirect` before overwriting a card's physical pages at a new mip level.
const SURFACE_CACHE_RESAMPLE_LIGHTING_WGSL: &str = r#"
struct ResampleQuad {
  dst_ndc: vec4<f32>,
  card_uv_rect: vec4<f32>,
  src_meta: vec4<u32>, // x = src_start, y = src_count, z = atlas_size, w = 0
};

struct ResampleSource {
  old_phys_rect: vec4<f32>,    // [x, y, w, h] in persistent atlas texels
  old_card_uv_rect: vec4<f32>, // [min_u, min_v, max_u, max_v]
};

@group(0) @binding(0) var t_sc_direct: texture_2d<f32>;
@group(0) @binding(1) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(2) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> s_quads: array<ResampleQuad>;
@group(0) @binding(4) var<storage, read> s_sources: array<ResampleSource>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) page_uv: vec2<f32>,
  @location(1) @interpolate(flat) card_uv_rect: vec4<f32>,
  @location(2) @interpolate(flat) src_meta: vec4<u32>,
};

struct FsOut {
  @location(0) direct_out: vec4<f32>,
  @location(1) indirect_out: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  let q = s_quads[ii];
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
  );
  let uv = corners[vi % 6u];
  var out: VsOut;
  out.pos = vec4<f32>(mix(q.dst_ndc.x, q.dst_ndc.z, uv.x), mix(q.dst_ndc.w, q.dst_ndc.y, uv.y), 0.0, 1.0);
  out.page_uv = uv;
  out.card_uv_rect = q.card_uv_rect;
  out.src_meta = q.src_meta;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  let card_uv = clamp(mix(in.card_uv_rect.xy, in.card_uv_rect.zw, in.page_uv), vec2<f32>(0.0), vec2<f32>(1.0));
  let src_start = in.src_meta.x;
  let src_end = min(src_start + in.src_meta.y, arrayLength(&s_sources));
  var best_idx = src_start;
  var best_dist = 1e30;
  for (var i = src_start; i < src_end; i = i + 1u) {
    let r = s_sources[i].old_card_uv_rect;
    let clamped = clamp(card_uv, r.xy, r.zw);
    let d = dot(card_uv - clamped, card_uv - clamped);
    if (d < best_dist) {
      best_dist = d;
      best_idx = i;
      if (d <= 0.0) {
        break;
      }
    }
  }
  var out: FsOut;
  out.direct_out = vec4<f32>(0.0);
  out.indirect_out = vec4<f32>(0.0);
  if (src_start >= src_end) {
    return out;
  }
  let src = s_sources[best_idx];
  let uv_span = max(src.old_card_uv_rect.zw - src.old_card_uv_rect.xy, vec2<f32>(1e-5));
  let src_uv = clamp((card_uv - src.old_card_uv_rect.xy) / uv_span, vec2<f32>(0.0), vec2<f32>(1.0));
  let lo = vec2<i32>(src.old_phys_rect.xy);
  let hi = max(lo, vec2<i32>(src.old_phys_rect.xy + src.old_phys_rect.zw) - vec2<i32>(1, 1));
  let fcoord = src.old_phys_rect.xy + src_uv * src.old_phys_rect.zw - vec2<f32>(0.5);
  let base = vec2<i32>(floor(fcoord));
  let frac = clamp(fcoord - vec2<f32>(base), vec2<f32>(0.0), vec2<f32>(1.0));
  let wx = array<f32, 2>(1.0 - frac.x, frac.x);
  let wy = array<f32, 2>(1.0 - frac.y, frac.y);

  var acc_dir = vec3<f32>(0.0);
  var acc_ind = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dy = 0; dy < 2; dy = dy + 1) {
    for (var dx = 0; dx < 2; dx = dx + 1) {
      let c = clamp(base + vec2<i32>(dx, dy), lo, hi);
      let depth = textureLoad(t_sc_depth, c, 0).r;
      if (depth < 0.9995) {
        let w = wx[dx] * wy[dy];
        acc_dir += textureLoad(t_sc_direct, c, 0).rgb * w;
        acc_ind += textureLoad(t_sc_indirect, c, 0).rgb * w;
        w_sum += w;
      }
    }
  }
  if (w_sum > 1e-5) {
    let inv_w = 1.0 / w_sum;
    out.direct_out = vec4<f32>(max(acc_dir * inv_w, vec3<f32>(0.0)), 1.0);
    out.indirect_out = vec4<f32>(max(acc_ind * inv_w, vec3<f32>(0.0)), 1.0);
  }
  return out;
}
"#;

// Runtime compute block compression for Surface Cache atlases: BC7 (Albedo, mode 6 with
// per-endpoint p-bits), BC5 (Normal, two BC4 channels), and BC6H (Emissive, unsigned mode 11
// with `[0, 65504]` half-float range clamping).
const SURFACE_CACHE_CARD_COMPRESS_BC_WGSL: &str = r#"
struct BcCompressParams {
  bounds: vec4<u32>, // x=min_bx, y=min_by, z=count_bx, w=count_by
};

@group(0) @binding(0) var t_cap_albedo: texture_2d<f32>;
@group(0) @binding(1) var t_cap_normal: texture_2d<f32>;
@group(0) @binding(2) var t_cap_emissive: texture_2d<f32>;
@group(0) @binding(3) var<uniform> u_params: BcCompressParams;
@group(0) @binding(4) var<storage, read_write> out_bc_albedo: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read_write> out_bc_normal: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read_write> out_bc_emissive: array<vec4<u32>>;

const BC7_WEIGHTS4 = array<u32, 16>(0u, 4u, 9u, 13u, 17u, 21u, 26u, 30u, 34u, 38u, 43u, 47u, 51u, 55u, 60u, 64u);

fn bc4_compress_channel(vals: array<f32, 16>) -> vec2<u32> {
  var lo = 1.0;
  var hi = 0.0;
  for (var i = 0u; i < 16u; i = i + 1u) {
    let v = clamp(vals[i], 0.0, 1.0);
    lo = min(lo, v);
    hi = max(hi, v);
  }
  let q0 = u32(clamp(round(hi * 255.0), 0.0, 255.0));
  let q1 = u32(clamp(round(lo * 255.0), 0.0, 255.0));
  var packed = vec2<u32>(q0 | (q1 << 8u), 0u);
  if (q0 == q1) {
    return packed;
  }
  let f0 = f32(q0) * (1.0 / 255.0);
  let f1 = f32(q1) * (1.0 / 255.0);
  let inv_span = 7.0 / max(f0 - f1, 1e-6);
  for (var t = 0u; t < 16u; t = t + 1u) {
    let v = clamp(vals[t], 0.0, 1.0);
    let step = u32(clamp(round((f0 - v) * inv_span), 0.0, 7.0));
    var idx = step + 1u;
    if (step == 0u) {
      idx = 0u;
    } else if (step == 7u) {
      idx = 1u;
    }
    if (t < 5u) {
      packed.x |= idx << (t * 3u + 16u);
    } else if (t == 5u) {
      packed.x |= (idx & 1u) << 31u;
      packed.y |= idx >> 1u;
    } else {
      packed.y |= idx << (t * 3u - 16u);
    }
  }
  return packed;
}

fn bc7_index4(t_in: f32) -> u32 {
  let t64 = clamp(t_in, 0.0, 1.0) * 64.0;
  var i = 0u;
  i += select(0u, 1u, t64 > 2.0);
  i += select(0u, 1u, t64 > 6.5);
  i += select(0u, 1u, t64 > 11.0);
  i += select(0u, 1u, t64 > 15.0);
  i += select(0u, 1u, t64 > 19.0);
  i += select(0u, 1u, t64 > 23.5);
  i += select(0u, 1u, t64 > 28.0);
  i += select(0u, 1u, t64 > 32.0);
  i += select(0u, 1u, t64 > 36.0);
  i += select(0u, 1u, t64 > 40.5);
  i += select(0u, 1u, t64 > 45.0);
  i += select(0u, 1u, t64 > 49.0);
  i += select(0u, 1u, t64 > 53.0);
  i += select(0u, 1u, t64 > 57.5);
  i += select(0u, 1u, t64 > 62.0);
  return i;
}

fn bc7_quantize7p(x: vec4<f32>) -> vec4<u32> {
  // Returns (q7.xyz, q7.w | (pbit << 8u))
  let e = clamp(x, vec4<f32>(0.0), vec4<f32>(1.0)) * 255.0;
  let q0 = vec4<u32>(clamp(round(e * 0.5), vec4<f32>(0.0), vec4<f32>(127.0)));
  let q1 = vec4<u32>(clamp(round((e - vec4<f32>(1.0)) * 0.5), vec4<f32>(0.0), vec4<f32>(127.0)));
  let d0 = vec4<f32>(q0 * 2u) - e;
  let d1 = vec4<f32>(q1 * 2u + vec4<u32>(1u)) - e;
  let p = select(0u, 1u, dot(d1, d1) < dot(d0, d0));
  let q = select(q0, q1, p == 1u);
  return vec4<u32>(q.x, q.y, q.z, q.w | (p << 8u));
}

fn bc7_principal_axis(texels: array<vec4<f32>, 16>, mean: vec3<f32>) -> vec3<f32> {
  var cd = vec3<f32>(0.0);
  var co = vec3<f32>(0.0);
  for (var i = 0u; i < 16u; i = i + 1u) {
    let x = texels[i].rgb - mean;
    cd += x * x;
    co += vec3<f32>(x.x * x.y, x.x * x.z, x.y * x.z);
  }
  var axis = vec3<f32>(co.y, co.z, cd.z);
  if (cd.x >= cd.y && cd.x >= cd.z) {
    axis = vec3<f32>(cd.x, co.x, co.y);
  } else if (cd.y >= cd.z) {
    axis = vec3<f32>(co.x, cd.y, co.z);
  }
  axis = select(vec3<f32>(0.57735), normalize(axis), dot(axis, axis) > 1e-24);
  for (var it = 0u; it < 4u; it = it + 1u) {
    let n = vec3<f32>(
      cd.x * axis.x + co.x * axis.y + co.y * axis.z,
      co.x * axis.x + cd.y * axis.y + co.z * axis.z,
      co.y * axis.x + co.z * axis.y + cd.z * axis.z,
    );
    let len = length(n);
    axis = select(axis, n / max(len, 1e-12), len > 1e-12);
  }
  return axis;
}

fn compress_bc7_mode6(texels: array<vec4<f32>, 16>) -> vec4<u32> {
  var mean_rgb = vec3<f32>(0.0);
  var a_min = 1.0;
  var a_max = 0.0;
  var a_mean = 0.0;
  for (var i = 0u; i < 16u; i = i + 1u) {
    mean_rgb += texels[i].rgb * (1.0 / 16.0);
    a_min = min(a_min, texels[i].a);
    a_max = max(a_max, texels[i].a);
    a_mean += texels[i].a * (1.0 / 16.0);
  }
  let axis = bc7_principal_axis(texels, mean_rgb);
  var t_min = 1e30;
  var t_max = -1e30;
  var at = 0.0;
  for (var i = 0u; i < 16u; i = i + 1u) {
    let t = dot(texels[i].rgb - mean_rgb, axis);
    t_min = min(t_min, t);
    t_max = max(t_max, t);
    at += (texels[i].a - a_mean) * t;
  }
  var lo = vec4<f32>(clamp(mean_rgb + axis * t_min, vec3<f32>(0.0), vec3<f32>(1.0)), select(a_max, a_min, at >= 0.0));
  var hi = vec4<f32>(clamp(mean_rgb + axis * t_max, vec3<f32>(0.0), vec3<f32>(1.0)), select(a_min, a_max, at >= 0.0));

  // One least-squares endpoint refit pass along the quantized 4-bit interpolation weights.
  let v0 = hi - lo;
  let l0 = dot(v0, v0);
  var aa = 0.0;
  var ab = 0.0;
  var bb = 0.0;
  var ax = vec4<f32>(0.0);
  var bx = vec4<f32>(0.0);
  for (var t = 0u; t < 16u; t = t + 1u) {
    let proj = select(0.0, clamp(dot(texels[t] - lo, v0) / max(l0, 1e-12), 0.0, 1.0), l0 > 1e-12);
    let b = f32(BC7_WEIGHTS4[bc7_index4(proj)]) * (1.0 / 64.0);
    let a = 1.0 - b;
    aa += a * a;
    ab += a * b;
    bb += b * b;
    ax += a * texels[t];
    bx += b * texels[t];
  }
  let det = aa * bb - ab * ab;
  if (det > 1e-3 * aa * bb) {
    lo = clamp((ax * bb - bx * ab) / det, vec4<f32>(0.0), vec4<f32>(1.0));
    hi = clamp((bx * aa - ax * ab) / det, vec4<f32>(0.0), vec4<f32>(1.0));
  }

  let qp0 = bc7_quantize7p(lo);
  let qp1 = bc7_quantize7p(hi);
  var q0 = vec4<u32>(qp0.x, qp0.y, qp0.z, qp0.w & 0x7fu);
  var q1 = vec4<u32>(qp1.x, qp1.y, qp1.z, qp1.w & 0x7fu);
  var p0 = (qp0.w >> 8u) & 1u;
  var p1 = (qp1.w >> 8u) & 1u;
  let e0 = vec4<f32>(q0 * 2u + vec4<u32>(p0)) * (1.0 / 255.0);
  let e1 = vec4<f32>(q1 * 2u + vec4<u32>(p1)) * (1.0 / 255.0);
  let seg = e1 - e0;
  let seg_len = dot(seg, seg);
  var idx: array<u32, 16>;
  for (var t = 0u; t < 16u; t = t + 1u) {
    let proj = select(0.0, clamp(dot(texels[t] - e0, seg) / max(seg_len, 1e-12), 0.0, 1.0), seg_len > 1e-12);
    idx[t] = bc7_index4(proj);
  }
  if (idx[0] > 7u) {
    let tq = q0;
    q0 = q1;
    q1 = tq;
    let tp = p0;
    p0 = p1;
    p1 = tp;
    for (var t = 0u; t < 16u; t = t + 1u) {
      idx[t] = 15u - idx[t];
    }
  }
  var block = vec4<u32>(0x40u, 0u, 0u, 0u);
  block.x |= (q0.x << 7u) | (q1.x << 14u) | (q0.y << 21u) | (q1.y << 28u);
  block.y |= (q1.y >> 4u) | (q0.z << 3u) | (q1.z << 10u) | (q0.w << 17u) | (q1.w << 24u) | (p0 << 31u);
  block.z |= p1 | ((idx[0] & 7u) << 1u);
  for (var k = 1u; k < 8u; k = k + 1u) {
    block.z |= idx[k] << (k * 4u);
  }
  for (var k2 = 8u; k2 < 16u; k2 = k2 + 1u) {
    block.w |= idx[k2] << ((k2 - 8u) * 4u);
  }
  return block;
}

fn f32_to_f16_bits(v: f32) -> u32 {
  let clamped = select(0.0, min(v, 65504.0), v >= 0.0);
  return pack2x16float(vec2<f32>(clamped, 0.0)) & 0xffffu;
}

fn bc6h_quantize10(c: vec3<f32>) -> vec3<u32> {
  let h = vec3<f32>(f32(f32_to_f16_bits(c.x)), f32(f32_to_f16_bits(c.y)), f32(f32_to_f16_bits(c.z)));
  return vec3<u32>(clamp(floor((h * 1024.0) / 31744.0), vec3<f32>(0.0), vec3<f32>(1023.0)));
}

fn bc6h_index4(c: vec3<f32>, axis: vec3<f32>, p0: f32, p1: f32) -> u32 {
  let span = p1 - p0;
  if (abs(span) < 1e-6) {
    return 0u;
  }
  let pos = f32(f32_to_f16_bits(max(dot(c, axis), 0.0)));
  let t = clamp((pos - p0) / span, 0.0, 1.0);
  return u32(clamp(t * 14.93333 + 0.03333 + 0.5, 0.0, 15.0));
}

fn compress_bc6h_mode11(texels: array<vec3<f32>, 16>) -> vec4<u32> {
  var bmin = texels[0];
  var bmax = texels[0];
  for (var i = 1u; i < 16u; i = i + 1u) {
    bmin = min(bmin, texels[i]);
    bmax = max(bmax, texels[i]);
  }
  var ep0 = bc6h_quantize10(bmin);
  var ep1 = bc6h_quantize10(bmax);
  let diff = bmax - bmin;
  let diff_sum = diff.x + diff.y + diff.z;
  var idx: array<u32, 16>;
  if (diff_sum > 1e-9) {
    let axis = diff / diff_sum;
    var p0 = f32(f32_to_f16_bits(max(dot(bmin, axis), 0.0)));
    var p1 = f32(f32_to_f16_bits(max(dot(bmax, axis), 0.0)));
    if (bc6h_index4(texels[0], axis, p0, p1) > 7u) {
      let tp = p0;
      p0 = p1;
      p1 = tp;
      let te = ep0;
      ep0 = ep1;
      ep1 = te;
    }
    for (var i = 0u; i < 16u; i = i + 1u) {
      idx[i] = bc6h_index4(texels[i], axis, p0, p1);
    }
  } else {
    for (var i = 0u; i < 16u; i = i + 1u) {
      idx[i] = 0u;
    }
  }
  var block = vec4<u32>(0x03u, 0u, 0u, 0u);
  block.x |= (ep0.x << 5u) | (ep0.y << 15u) | (ep0.z << 25u);
  block.y |= (ep0.z >> 7u) | (ep1.x << 3u) | (ep1.y << 13u) | (ep1.z << 23u);
  block.z |= (ep1.z >> 9u) | ((idx[0] & 7u) << 1u);
  for (var k = 1u; k < 8u; k = k + 1u) {
    block.z |= idx[k] << (k * 4u);
  }
  for (var k2 = 8u; k2 < 16u; k2 = k2 + 1u) {
    block.w |= idx[k2] << ((k2 - 8u) * 4u);
  }
  return block;
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u_params.bounds.z || gid.y >= u_params.bounds.w) {
    return;
  }
  let bx = u_params.bounds.x + gid.x;
  let by = u_params.bounds.y + gid.y;
  let base_px = vec2<i32>(i32(bx * 4u), i32(by * 4u));

  var alb: array<vec4<f32>, 16>;
  var nx: array<f32, 16>;
  var ny: array<f32, 16>;
  var emi: array<vec3<f32>, 16>;
  for (var py = 0; py < 4; py = py + 1) {
    for (var px = 0; px < 4; px = px + 1) {
      let idx = u32(py * 4 + px);
      let c = base_px + vec2<i32>(px, py);
      let a = textureLoad(t_cap_albedo, c, 0);
      let n = textureLoad(t_cap_normal, c, 0);
      let e = textureLoad(t_cap_emissive, c, 0).rgb;
      let valid = n.w > 0.5;
      alb[idx] = select(vec4<f32>(0.0), vec4<f32>(clamp(a.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0), valid);
      nx[idx] = select(0.5, clamp(n.x, 0.0, 1.0), valid);
      ny[idx] = select(0.5, clamp(n.y, 0.0, 1.0), valid);
      let safe_e = vec3<f32>(
        select(0.0, min(e.x, 65504.0), e.x >= 0.0),
        select(0.0, min(e.y, 65504.0), e.y >= 0.0),
        select(0.0, min(e.z, 65504.0), e.z >= 0.0),
      );
      emi[idx] = select(vec3<f32>(0.0), safe_e, valid);
    }
  }

  let out_idx = by * 128u + bx;
  out_bc_albedo[out_idx] = compress_bc7_mode6(alb);
  out_bc_normal[out_idx] = vec4<u32>(bc4_compress_channel(nx), bc4_compress_channel(ny));
  out_bc_emissive[out_idx] = compress_bc6h_mode11(emi);
}
"#;

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn mul_mat4_col_major(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for col in 0..4 {
        let c = col * 4;
        let b0 = b[c];
        let b1 = b[c + 1];
        let b2 = b[c + 2];
        let b3 = b[c + 3];
        out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    out
}

/// Computes the exact Reverse-Z orthographic `(view_mat, view_proj, cam_pos)` for one card page.
///
/// Convention matches WGSL Surface Cache card sampling and orthographic card capture:
/// - Card camera sits at front face `C = world_origin + ez * world_axis_z`, looking along `-Z`.
/// - `u = [min_u, max_u]` maps `x in [(2*min_u-1)*ex, (2*max_u-1)*ex]` -> NDC `[-1, +1]`.
/// - `v = [min_v, max_v]` (top=0, bottom=1) maps `y in [(1-2*max_v)*ey, (1-2*min_v)*ey]` -> NDC `[-1, +1]`.
/// - Reverse-Z WebGPU depth: `z_view = 0` (front) -> `ndc_z = 1.0`; `z_view = -2*ez` (back) -> `ndc_z = 0.0`.
pub fn compute_card_capture_matrices(
    world_origin: [f32; 3],
    wx: [f32; 3],
    wy: [f32; 3],
    wz: [f32; 3],
    local_extent: [f32; 3],
    card_uv_rect: [f32; 4],
) -> ([f32; 16], [f32; 16], [f32; 3]) {
    let ex = local_extent[0].max(1e-4);
    let ey = local_extent[1].max(1e-4);
    let ez = local_extent[2].max(1e-4);
    let cam_pos = [
        world_origin[0] + wz[0] * ez,
        world_origin[1] + wz[1] * ez,
        world_origin[2] + wz[2] * ez,
    ];
    // Column-major view matrix whose rows 0, 1, 2 are wx, wy, wz.
    let view_mat: [f32; 16] = [
        wx[0],
        wy[0],
        wz[0],
        0.0,
        wx[1],
        wy[1],
        wz[1],
        0.0,
        wx[2],
        wy[2],
        wz[2],
        0.0,
        -dot3(cam_pos, wx),
        -dot3(cam_pos, wy),
        -dot3(cam_pos, wz),
        1.0,
    ];
    let min_u = card_uv_rect[0];
    let min_v = card_uv_rect[1];
    let max_u = card_uv_rect[2];
    let max_v = card_uv_rect[3];
    let left = (2.0 * min_u - 1.0) * ex;
    let right = (2.0 * max_u - 1.0) * ex;
    let top = (1.0 - 2.0 * min_v) * ey;
    let bottom = (1.0 - 2.0 * max_v) * ey;
    let dx = (right - left).max(1e-5);
    let dy = (top - bottom).max(1e-5);
    let dz = (2.0 * ez).max(1e-5);
    // Column-major Reverse-Z ortho projection (`ndc_z = 1.0 + z_view / (2 * ez)`).
    let proj_mat: [f32; 16] = [
        2.0 / dx,
        0.0,
        0.0,
        0.0,
        0.0,
        2.0 / dy,
        0.0,
        0.0,
        0.0,
        0.0,
        1.0 / dz,
        0.0,
        -(right + left) / dx,
        -(top + bottom) / dy,
        1.0,
        1.0,
    ];
    let view_proj = mul_mat4_col_major(&proj_mat, &view_mat);
    (view_mat, view_proj, cam_pos)
}

fn build_card_capture_view_uniform(
    cap: &PendingCardCapture,
) -> [u8; VIEW_UNIFORM_SLOT_STRIDE as usize] {
    let mut f = [0.0f32; (VIEW_UNIFORM_SLOT_STRIDE / 4) as usize];
    let (view_mat, view_proj, cam_pos) = compute_card_capture_matrices(
        cap.world_origin,
        cap.world_axis_x,
        cap.world_axis_y,
        cap.world_axis_z,
        cap.local_extent,
        cap.card_uv_rect,
    );
    let pre_exp = cap.cached_pre_exposure.max(1e-4);
    f[0..16].copy_from_slice(&view_proj);
    f[16] = cam_pos[0];
    f[17] = cam_pos[1];
    f[18] = cam_pos[2];
    f[19] = pre_exp;
    // env_meta.w carries cached_pre_exposure for shaders/047.wgsl emissive encoding.
    f[139] = pre_exp;
    f[156..172].copy_from_slice(&view_mat);
    // clip_meta.w = 1.0 (is_ortho)
    f[179] = 1.0;
    let viewport_packed =
        ((cap.capture_rect.w & 0xFFFF) | ((cap.capture_rect.h & 0xFFFF) << 16)) as u32;
    f[180] = f32::from_bits(KERNEL_VIEW_FLAG_IS_ORTHO);
    f[181] = f32::from_bits(viewport_packed);
    // frame_time_viewport (f[500..504]) carries elapsed_seconds & capture rect dimensions.
    f[500] = cap.elapsed_seconds;
    f[501] = cap.elapsed_seconds;
    f[502] = cap.capture_rect.w as f32;
    f[503] = cap.capture_rect.h as f32;
    // translated_world_origin (f[504..508]) stays [0,0,0,0] so world positions stay unshifted.
    let mut out = [0u8; VIEW_UNIFORM_SLOT_STRIDE as usize];
    for (i, val) in f.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&val.to_le_bytes());
    }
    out
}

impl WgpuKernelExecutor {
    pub(super) fn resolve_surface_cache_binding(
        &self,
        slot: u32,
        kind: u32,
    ) -> Option<wgpu::BindGroupEntry<'_>> {
        match kind {
            BINDING_KIND_SCENE_SC_MESH_CARDS => {
                self.surface_cache
                    .mesh_cards_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_CARDS => {
                self.surface_cache
                    .cards_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_CARD_PAGES => {
                self.surface_cache
                    .card_pages_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_PAGE_TABLE => {
                self.surface_cache
                    .page_table_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_DEPTH_ATLAS => {
                self.surface_cache
                    .depth_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_ALBEDO_ATLAS => {
                self.surface_cache
                    .albedo_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_NORMAL_ATLAS => {
                self.surface_cache
                    .normal_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_EMISSIVE_ATLAS => {
                self.surface_cache
                    .emissive_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_PARAMS => {
                self.surface_cache
                    .params_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_DIRECT_ATLAS | BINDING_KIND_SCENE_SC_DIRECT_STORAGE => {
                self.surface_cache
                    .direct_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_INDIRECT_ATLAS | BINDING_KIND_SCENE_SC_INDIRECT_STORAGE => {
                self.surface_cache
                    .indirect_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_FINAL_ATLAS | BINDING_KIND_SCENE_SC_FINAL_STORAGE => {
                self.surface_cache
                    .final_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_PAGE_STATE => {
                self.surface_cache
                    .page_state_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_TILE_SHADOW_DS => {
                self.surface_cache
                    .tile_shadow_ds_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_FEEDBACK_RAW => {
                self.surface_cache
                    .feedback_raw_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED => {
                self.surface_cache
                    .feedback_compacted_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            _ => None,
        }
    }

    /// Ensures the `SurfaceCacheCardCopy` render pipeline and transient capture buffers are ready,
    /// then encodes `kernel.sc.card_capture` (512x512 Reverse-Z ortho MRT) followed by
    /// `kernel.sc.card_copy` (1:1 texel copy into persistent `sc_depth/albedo/normal/emissive`).
    pub(crate) fn encode_surface_cache_captures(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        deferred_buffers: &mut Vec<wgpu::Buffer>,
    ) {
        if self.surface_cache.pending_captures().is_empty() {
            return;
        }
        let raw_captures: Vec<PendingCardCapture> = self.surface_cache.pending_captures().to_vec();
        self.surface_cache.clear_pending_captures();
        if self.scene_4bgl.is_none() || self.surface_cache.atlases.is_none() {
            return;
        }

        // Resolve GPU object rows up front so any member whose batch row is not yet synchronized
        // is skipped safely (leaving `needs_capture = true` for retry) instead of panicking.
        let mut captures: Vec<PendingCardCapture> = Vec::with_capacity(raw_captures.len());
        let mut capture_object_rows: Vec<u32> = Vec::with_capacity(raw_captures.len());
        let mut missing_pages: Vec<u32> = Vec::new();
        {
            let Some(s4) = self.scene_4bgl.as_ref() else {
                return;
            };
            for cap in raw_captures {
                let object_row = match cap.batch_offset {
                    None => Some(cap.scene_row),
                    Some(offset) => s4.batch_object_row(offset),
                };
                if let Some(row) = object_row {
                    captures.push(cap);
                    capture_object_rows.push(row);
                } else {
                    missing_pages.push(cap.gpu_page_index);
                }
            }
        }
        if !missing_pages.is_empty() {
            self.surface_cache.mark_pages_needs_capture(&missing_pages);
        }
        if captures.is_empty() {
            return;
        }

        // 1. Pre-compile any needed 4-BGL card capture PSOs and custom material bind groups.
        //    Skinned meshes (`skin_slot != 0`) automatically use a specialized skinned card-capture
        //    shader reading `@group(2) @binding(4) s_skin_joints` so cards capture posed geometry.
        let mut capture_psos: Vec<[u32; 4]> = Vec::with_capacity(captures.len());
        let mut capture_use_ext_vb: Vec<bool> = Vec::with_capacity(captures.len());
        for cap in &captures {
            let ext_vb_vertex = cap.skin_slot != 0
                && self
                    .meshes
                    .get(&cap.mesh_id)
                    .filter(|m| m.vertex_count > 0)
                    .and_then(|m| {
                        let bid = self.meshes.external_vb.get(&cap.mesh_id)?;
                        let b = self.buffers.get(bid)?;
                        if !b.usage().contains(wgpu::BufferUsages::VERTEX) {
                            return None;
                        }
                        let vcount = u64::from(m.vertex_count);
                        let min_bytes_80 = vcount.checked_mul(80)?;
                        // Only pick the 80B interleaved skinned external_vb path when the buffer
                        // actually carries an 80-byte per-vertex stride (pos/norm/uv/tan + joints +
                        // weights), not a 48-byte rigid morph or mismatched custom stride.
                        Some(b.size() >= min_bytes_80 && (b.size() / vcount) == 80)
                    })
                    .unwrap_or(false);
            capture_use_ext_vb.push(ext_vb_vertex);
            let effective_shader_id = if cap.skin_slot != 0 {
                self.resolve_skinned_card_capture_shader(
                    cap.card_shader_id,
                    cap.mesh_id,
                    cap.vertex_layout_id,
                    ext_vb_vertex,
                )
            } else {
                cap.card_shader_id
            };
            let pso_key = PsoKey::pack(
                effective_shader_id,
                cap.vertex_layout_id,
                0,
                PASS_TAG_GBUFFER,
                LAYOUT_FAMILY_SCENE_4BGL,
                cap.render_state_bits,
                0,
            )
            .to_u32x4();
            capture_psos.push(pso_key);

            if !ext_vb_vertex && self.meshes.vertex_streams.contains_key(&cap.mesh_id) {
                self.ensure_split_stream_render_pipeline_for_mesh(
                    pso_key[0],
                    pso_key[1],
                    pso_key[2],
                    pso_key[3],
                    0,
                    1,
                    &CAP_COLOR_FORMATS,
                    Some(CAP_DEPTH_FORMAT),
                    cap.mesh_id,
                );
            } else {
                self.ensure_render_pipeline(
                    pso_key[0],
                    pso_key[1],
                    pso_key[2],
                    pso_key[3],
                    0,
                    1,
                    &CAP_COLOR_FORMATS,
                    Some(CAP_DEPTH_FORMAT),
                );
            }
            self.ensure_card_capture_custom_material_bg(effective_shader_id, cap.material_id);
        }

        // 2. Upload per-capture ViewUniforms (2048B stride), instance_rows (`u32[k] = scene_row`),
        //    and `SurfaceCacheCardCopy` quad descriptors, growing transient buffers when needed.
        let view_stride = VIEW_UNIFORM_SLOT_STRIDE as usize;
        let mut view_bytes = vec![0u8; captures.len() * view_stride];
        let mut row_bytes = Vec::with_capacity(captures.len() * 4);
        let mut quad_bytes = Vec::with_capacity(captures.len() * COPY_QUAD_STRIDE_BYTES);
        let mut resample_quad_bytes: Vec<u8> = Vec::new();
        let mut resample_source_bytes: Vec<u8> = Vec::new();
        let mut resample_quad_count = 0u32;
        let mut resample_source_count = 0u32;
        let mut bc_min_bx = BC_BLOCKS_PER_ROW;
        let mut bc_min_by = BC_BLOCKS_PER_ROW;
        let mut bc_max_bx = 0u32;
        let mut bc_max_by = 0u32;

        let atlas_size_u = self
            .surface_cache
            .atlases
            .as_ref()
            .map_or(4096u32, |a| a.atlas_size);
        let atlas_size_f = atlas_size_u as f32;
        let inv_atlas = 1.0 / atlas_size_f;
        let inv_cap = 1.0 / (SC_CAPTURE_ATLAS_SIZE as f32);

        for (k, cap) in captures.iter().enumerate() {
            let ubo = build_card_capture_view_uniform(cap);
            view_bytes[k * view_stride..(k + 1) * view_stride].copy_from_slice(&ubo);
            let object_row = capture_object_rows[k];
            row_bytes.extend_from_slice(&object_row.to_le_bytes());

            let has_resample = !cap.is_recapture && !cap.resample_sources.is_empty();
            if has_resample {
                let src_start = resample_source_count;
                let src_count = cap.resample_sources.len() as u32;
                for s in &cap.resample_sources {
                    for v in s.old_phys_rect {
                        resample_source_bytes.extend_from_slice(&v.to_le_bytes());
                    }
                    for v in s.old_card_uv_rect {
                        resample_source_bytes.extend_from_slice(&v.to_le_bytes());
                    }
                }
                resample_source_count += src_count;
                let cx0 = (cap.capture_rect.x as f32 * inv_cap) * 2.0 - 1.0;
                let cx1 = ((cap.capture_rect.x + cap.capture_rect.w) as f32 * inv_cap) * 2.0 - 1.0;
                let cy_top = 1.0 - (cap.capture_rect.y as f32 * inv_cap) * 2.0;
                let cy_bot =
                    1.0 - ((cap.capture_rect.y + cap.capture_rect.h) as f32 * inv_cap) * 2.0;
                for v in [
                    cx0,
                    cy_bot,
                    cx1,
                    cy_top,
                    cap.card_uv_rect[0],
                    cap.card_uv_rect[1],
                    cap.card_uv_rect[2],
                    cap.card_uv_rect[3],
                ] {
                    resample_quad_bytes.extend_from_slice(&v.to_le_bytes());
                }
                for u in [src_start, src_count, atlas_size_u, 0u32] {
                    resample_quad_bytes.extend_from_slice(&u.to_le_bytes());
                }
                resample_quad_count += 1;
            }

            let bx0 = cap.capture_rect.x / 4;
            let by0 = cap.capture_rect.y / 4;
            let bx1 = (cap.capture_rect.x + cap.capture_rect.w)
                .div_ceil(4)
                .min(BC_BLOCKS_PER_ROW);
            let by1 = (cap.capture_rect.y + cap.capture_rect.h)
                .div_ceil(4)
                .min(BC_BLOCKS_PER_ROW);
            bc_min_bx = bc_min_bx.min(bx0);
            bc_min_by = bc_min_by.min(by0);
            bc_max_bx = bc_max_bx.max(bx1);
            bc_max_by = bc_max_by.max(by1);

            let dx0 = (cap.physical_rect.x as f32 * inv_atlas) * 2.0 - 1.0;
            let dx1 = ((cap.physical_rect.x + cap.physical_rect.w) as f32 * inv_atlas) * 2.0 - 1.0;
            let dy_top = 1.0 - (cap.physical_rect.y as f32 * inv_atlas) * 2.0;
            let dy_bot =
                1.0 - ((cap.physical_rect.y + cap.physical_rect.h) as f32 * inv_atlas) * 2.0;
            let vals: [f32; 16] = [
                dx0,
                dy_bot,
                dx1,
                dy_top,
                cap.capture_rect.x as f32,
                cap.capture_rect.y as f32,
                cap.capture_rect.w as f32,
                cap.capture_rect.h as f32,
                cap.capture_rect.x as f32,
                cap.capture_rect.y as f32,
                (cap.capture_rect.x + cap.capture_rect.w) as f32,
                (cap.capture_rect.y + cap.capture_rect.h) as f32,
                if has_resample { 1.0 } else { 0.0 },
                0.0,
                0.0,
                0.0,
            ];
            for v in vals {
                quad_bytes.extend_from_slice(&v.to_le_bytes());
            }
        }

        let Some(s4) = self.scene_4bgl.as_ref() else {
            return;
        };
        let bgl_view = &s4.bgl_view;
        let bgl_instances = &s4.bgl_instances;
        let device = &self.device;
        let queue = &self.queue;

        let bc_bounds = [
            bc_min_bx,
            bc_min_by,
            bc_max_bx.saturating_sub(bc_min_bx),
            bc_max_by.saturating_sub(bc_min_by),
        ];
        if let Some(ref mut atlases) = self.surface_cache.atlases {
            ensure_copy_pipelines(device, atlases);
            if resample_quad_count > 0 {
                ensure_resample_pipeline(device, atlases);
                upload_resample_buffers(
                    device,
                    queue,
                    atlases,
                    &resample_quad_bytes,
                    &resample_source_bytes,
                    deferred_buffers,
                );
            }
            if atlases.bc_compression && bc_bounds[2] > 0 && bc_bounds[3] > 0 {
                ensure_bc_compress_pipeline(device, atlases);
                if let Some(ref pbuf) = atlases.bc_params_buf {
                    let mut pbytes = [0u8; 16];
                    for (i, &u) in bc_bounds.iter().enumerate() {
                        pbytes[i * 4..i * 4 + 4].copy_from_slice(&u.to_le_bytes());
                    }
                    queue.write_buffer(pbuf, 0, &pbytes);
                }
            }
            upload_capture_transient_buffers(
                device,
                queue,
                atlases,
                bgl_view,
                bgl_instances,
                &view_bytes,
                &row_bytes,
                &quad_bytes,
                deferred_buffers,
            );
        }

        // 3. Pass 1: `kernel.sc.card_capture` — rasterize each dirty page into the transient 512x512 atlas.
        let Some(ref atlases) = self.surface_cache.atlases else {
            return;
        };
        let Some(ref s4) = self.scene_4bgl else {
            return;
        };
        let (Some(ref cap_view_bg), Some(ref cap_rows_bg)) =
            (&atlases.capture_view_bg, &atlases.capture_rows_bg)
        else {
            return;
        };
        {
            let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.card_capture"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_normal_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.5,
                                g: 0.5,
                                b: 0.0,
                                a: 0.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_emissive_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &atlases.cap_depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0), // Reverse-Z clear far = 0.0
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rpass.set_bind_group(2, &s4.mesh_scene_bind_group, &[]);
            rpass.set_bind_group(3, cap_rows_bg, &[]);

            for (k, cap) in captures.iter().enumerate() {
                let Some(mesh) = self.meshes.get(&cap.mesh_id) else {
                    continue;
                };
                let Some(mat) = self.materials.get(&cap.material_id) else {
                    continue;
                };
                let [w0, w1, w2, w3] = capture_psos[k];

                // Resolve split-stream or interleaved PSO & bind vertex buffer(s).
                let use_ext_vb = capture_use_ext_vb[k];
                let (has_custom_mat, custom_layout_idx) = if !use_ext_vb
                    && self.meshes.vertex_streams.contains_key(&cap.mesh_id)
                {
                    let streams = &self.meshes.vertex_streams[&cap.mesh_id];
                    let Some((variant, bindings, binding_count)) = self.resolve_split_stream_pso(
                        w0,
                        w1,
                        w2,
                        w3,
                        1,
                        &CAP_COLOR_FORMATS,
                        Some(CAP_DEPTH_FORMAT),
                        streams,
                    ) else {
                        continue;
                    };
                    rpass.set_pipeline(&variant.pipeline);
                    let vb_size = mesh.vb.size();
                    for b in &bindings[..binding_count] {
                        let st = &streams[b.stream_index];
                        let end = st.offset.saturating_add(st.size).min(vb_size);
                        if st.offset <= end {
                            rpass.set_vertex_buffer(b.gpu_slot, mesh.vb.slice(st.offset..end));
                        }
                    }
                    (variant.has_custom_mat_layout, variant.custom_mat_layout_idx)
                } else {
                    let Some(base) = self.pso_by_key.get(&[w0, w1, w2, w3]).or_else(|| {
                        self.resolve_pso_for_pass(
                            w0,
                            w1,
                            w2,
                            w3,
                            0,
                            1,
                            &CAP_COLOR_FORMATS,
                            Some(CAP_DEPTH_FORMAT),
                        )
                    }) else {
                        continue;
                    };
                    rpass.set_pipeline(&base.pipeline);
                    let vb_ref = if use_ext_vb {
                        self.meshes
                            .external_vb
                            .get(&cap.mesh_id)
                            .and_then(|bid| self.buffers.get(bid))
                            .unwrap_or(&mesh.vb)
                    } else {
                        &mesh.vb
                    };
                    rpass.set_vertex_buffer(0, vb_ref.slice(..));
                    (base.has_custom_mat_layout, base.custom_mat_layout_idx)
                };

                let mat_bg = if has_custom_mat {
                    custom_layout_idx
                        .and_then(|idx| mat.override_custom_bind_groups.get(&idx))
                        .or(mat.custom_bind_group.as_ref())
                        .or(mat.bind_group.as_ref())
                } else {
                    mat.bind_group.as_ref()
                };
                let Some(mat_bg) = mat_bg else {
                    continue;
                };

                let rx = cap
                    .capture_rect
                    .x
                    .min(SC_CAPTURE_ATLAS_SIZE.saturating_sub(1));
                let ry = cap
                    .capture_rect
                    .y
                    .min(SC_CAPTURE_ATLAS_SIZE.saturating_sub(1));
                let rw = cap.capture_rect.w.min(SC_CAPTURE_ATLAS_SIZE - rx).max(1);
                let rh = cap.capture_rect.h.min(SC_CAPTURE_ATLAS_SIZE - ry).max(1);
                rpass.set_viewport(rx as f32, ry as f32, rw as f32, rh as f32, 0.0, 1.0);
                rpass.set_scissor_rect(rx, ry, rw, rh);
                rpass.set_bind_group(0, cap_view_bg, &[(k as u32) * VIEW_UNIFORM_SLOT_STRIDE]);
                rpass.set_bind_group(1, mat_bg, &[]);

                let inst = (k as u32)..(k as u32 + 1);
                if let Some(ref ib) = mesh.ib {
                    let fmt = if mesh.is_uint32_index {
                        wgpu::IndexFormat::Uint32
                    } else {
                        wgpu::IndexFormat::Uint16
                    };
                    rpass.set_index_buffer(ib.slice(..), fmt);
                    if cap.submeshes.is_empty() {
                        if mesh.index_count > 0 {
                            rpass.draw_indexed(0..mesh.index_count, 0, inst);
                        }
                    } else {
                        for sm in &cap.submeshes {
                            if sm.index_count > 0 {
                                rpass.draw_indexed(
                                    sm.first_index..sm.first_index.saturating_add(sm.index_count),
                                    sm.base_vertex,
                                    inst.clone(),
                                );
                            }
                        }
                    }
                } else if cap.submeshes.is_empty() {
                    if mesh.vertex_count > 0 {
                        rpass.draw(0..mesh.vertex_count, inst);
                    }
                } else {
                    for sm in &cap.submeshes {
                        if sm.vertex_count > 0 {
                            rpass.draw(
                                sm.first_vertex..sm.first_vertex.saturating_add(sm.vertex_count),
                                inst.clone(),
                            );
                        }
                    }
                }
            }
        }

        // 4. Pass 1b: `kernel.sc.resample_lighting` (`SurfaceCacheCardResample`) — runs BEFORE
        //    persistent atlases are overwritten so resolution reallocations & sparse hi-res
        //    upgrades preserve existing lighting!
        if resample_quad_count > 0 {
            encode_resample_lighting_pass(encoder, atlases, resample_quad_count);
        }

        // 5. Pass 2: Copy transient capture atlas into persistent `sc_depth/albedo/normal/emissive`
        //    via runtime compute BC7/BC5/BC6H compression when supported, or 4-MRT copy fallback.
        encode_copy_or_bc_compress_passes(encoder, atlases, &captures, bc_bounds);

        // 6. Pass 2d: `kernel.sc.card_copy_lighting` — write resampled direct/indirect/final (or
        //    zero direct/indirect + seed final=emissive for brand-new cards) onto newly allocated
        //    physical slots while preserving in-place material recaptures.
        let new_capture_count = captures.iter().take_while(|c| !c.is_recapture).count() as u32;
        if new_capture_count > 0 {
            encode_copy_lighting_pass(encoder, atlases, new_capture_count);
        }
    }

    /// Removes synthetic skinned card-capture shaders derived from `base_shader_id` from both
    /// `SurfaceCacheState` and the executor's shader/PSO registries.
    #[allow(dead_code)]
    pub(crate) fn clear_skinned_card_shaders_for(&mut self, base_shader_id: u32) {
        let removed = self
            .surface_cache
            .clear_skinned_card_shaders_for(base_shader_id);
        for synth_id in removed {
            self.destroy_shader_program(synth_id);
        }
    }

    /// Removes all synthetic skinned card-capture shaders registered by Surface Cache capture.
    #[allow(dead_code)]
    pub(crate) fn dispose_skinned_card_shaders(&mut self) {
        let removed = self.surface_cache.drain_skinned_card_shader_ids();
        for synth_id in removed {
            self.destroy_shader_program(synth_id);
        }
    }

    fn resolve_skinned_card_capture_shader(
        &mut self,
        base_shader_id: u32,
        mesh_id: u32,
        vertex_layout_id: u16,
        use_ext_vb: bool,
    ) -> u32 {
        let base_key = Self::shader_map_key(base_shader_id);
        let Some(base_desc) = self.shaders.get(&base_key).map(|s| s.desc.clone()) else {
            self.clear_skinned_card_shaders_for(base_shader_id);
            return base_shader_id;
        };
        if base_desc.code.contains("s_skin_joints") {
            return base_shader_id;
        }
        let streams = if use_ext_vb {
            None
        } else {
            self.meshes.vertex_streams.get(&mesh_id)
        };
        let has_split_streams = streams.is_some();
        let mut joints_is_u32 = false;
        let mut uses_packed_frame14 = false;
        if let Some(ss) = streams {
            for st in ss {
                for attr in &st.attributes {
                    if attr.shader_location == 4 && attr.format.starts_with("uint") {
                        joints_is_u32 = true;
                    }
                    if attr.shader_location == 14 {
                        uses_packed_frame14 = true;
                    }
                }
            }
        } else if matches!(
            vertex_layout_id as u8,
            VERTEX_LAYOUT_ID_SKINNED_PACKED_36
                | VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40
                | VERTEX_LAYOUT_ID_SKINNED_DEPTH_24
        ) {
            joints_is_u32 = true;
        }
        // When binding a single interleaved VB (no split streams) against a 48B base card shader,
        // verify the bound VB actually has an 80-byte skinned stride before specializing to 80B.
        let needs_80b_upgrade = base_desc.vertex_buffer_layouts.len() == 1
            && base_desc.vertex_buffer_layouts[0].array_stride == 48
            && !base_desc.vertex_buffer_layouts[0]
                .attributes
                .iter()
                .any(|a| a.shader_location == 4 || a.shader_location == 5);
        if !has_split_streams && needs_80b_upgrade {
            let bound_vb_is_80b = self
                .meshes
                .get(&mesh_id)
                .filter(|m| m.vertex_count > 0)
                .is_some_and(|m| {
                    let vcount = u64::from(m.vertex_count);
                    let Some(min_bytes_80) = vcount.checked_mul(80) else {
                        return false;
                    };
                    if use_ext_vb {
                        self.meshes
                            .external_vb
                            .get(&mesh_id)
                            .and_then(|bid| self.buffers.get(bid))
                            .is_some_and(|b| b.size() >= min_bytes_80 && (b.size() / vcount) == 80)
                    } else {
                        m.raw_vertex_stride == 80 && m.vb.size() >= min_bytes_80
                    }
                });
            if !bound_vb_is_80b {
                return base_shader_id;
            }
        }
        let mut code_hash: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in base_desc.code.as_bytes() {
            code_hash = (code_hash ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3);
        }
        let variant_bits = u8::from(joints_is_u32) | (u8::from(uses_packed_frame14) << 1);
        if let Some(&cached_id) = self
            .surface_cache
            .skinned_card_shaders
            .get(&(base_shader_id, variant_bits))
        {
            let hash_matches = self
                .surface_cache
                .skinned_card_shader_hashes
                .get(&(base_shader_id, variant_bits))
                .copied()
                == Some(code_hash);
            if hash_matches && self.shaders.contains_key(&Self::shader_map_key(cached_id)) {
                return cached_id;
            }
            self.surface_cache
                .skinned_card_shaders
                .remove(&(base_shader_id, variant_bits));
            self.surface_cache
                .skinned_card_shader_hashes
                .remove(&(base_shader_id, variant_bits));
            self.destroy_shader_program(cached_id);
        }
        let Some(skinned_wgsl) = specialize_card_capture_wgsl_for_skinning(
            &base_desc.code,
            joints_is_u32,
            uses_packed_frame14,
        ) else {
            return base_shader_id;
        };
        let mut new_desc = base_desc;
        new_desc.code = skinned_wgsl;
        new_desc.label = Some(format!(
            "{}.skinned.v{variant_bits}",
            new_desc
                .label
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("kernel.sc.card_capture")
        ));
        if needs_80b_upgrade {
            let vb0 = &mut new_desc.vertex_buffer_layouts[0];
            vb0.array_stride = 80;
            vb0.attributes.push(NativeVertexAttribute {
                format: if joints_is_u32 {
                    "uint32x4".to_owned()
                } else {
                    "float32x4".to_owned()
                },
                offset: 48,
                shader_location: 4,
            });
            vb0.attributes.push(NativeVertexAttribute {
                format: "float32x4".to_owned(),
                offset: 64,
                shader_location: 5,
            });
        }
        let mut allocated_synth_id = None;
        for _ in 0..=0xFFFFu32 {
            let seq = self.surface_cache.next_skinned_card_shader_seq & 0xFFFF;
            self.surface_cache.next_skinned_card_shader_seq =
                self.surface_cache.next_skinned_card_shader_seq.wrapping_add(1);
            let candidate = SC_SKINNED_SHADER_ID_BASE | seq;
            if !self.shaders.contains_key(&Self::shader_map_key(candidate))
                && !self
                    .surface_cache
                    .skinned_card_shaders
                    .values()
                    .any(|&v| v == candidate)
            {
                allocated_synth_id = Some(candidate);
                break;
            }
        }
        let Some(synth_id) = allocated_synth_id else {
            return base_shader_id;
        };
        if self.register_shader_program(synth_id, new_desc).is_ok() {
            self.surface_cache
                .skinned_card_shaders
                .insert((base_shader_id, variant_bits), synth_id);
            self.surface_cache
                .skinned_card_shader_hashes
                .insert((base_shader_id, variant_bits), code_hash);
            synth_id
        } else {
            base_shader_id
        }
    }

    fn ensure_card_capture_custom_material_bg(&mut self, shader_id: u32, material_id: u32) {
        let override_layout = self
            .shaders
            .get(&Self::shader_map_key(shader_id))
            .and_then(|s| s.desc.custom_material_layout.clone());
        let (Some(layout_entries), Some(ref mut s4)) =
            (override_layout.as_deref(), self.scene_4bgl.as_mut())
        else {
            return;
        };
        let layout_idx =
            s4.get_or_create_custom_material_layout_index(&self.device, layout_entries);
        let need_create = self
            .materials
            .get(&material_id)
            .is_some_and(|m| !m.override_custom_bind_groups.contains_key(&layout_idx));
        if !need_create {
            return;
        }
        let Some(mat) = self.materials.get(&material_id) else {
            return;
        };
        let merged = Self::merge_custom_material_bindings(
            layout_entries,
            &mat.custom_bindings,
            mat.base_color_texture_id,
            mat.sampler_id,
            mat.normal_texture_id,
            mat.metallic_roughness_texture_id,
            mat.emissive_texture_id,
            mat.occlusion_texture_id,
        );
        let textures = &self.textures;
        let dynamic_textures = &self.dynamic_textures;
        let pool_textures = &self.pool_textures;
        let samplers = &self.samplers;
        let buffers = &self.buffers;
        let bg = s4.create_custom_material_bind_group_with_layout(
            &self.device,
            layout_idx,
            layout_entries,
            &mat.uniform_buffer,
            &merged,
            |tid| {
                if (tid & TEMP_TEXTURE_TAG_BIT) != 0 {
                    pool_textures
                        .get(&(tid & !TEMP_TEXTURE_TAG_BIT))
                        .map(|t| (&t.view, t.format))
                } else {
                    textures
                        .get(&tid)
                        .or_else(|| dynamic_textures.get(&tid))
                        .map(|t| (&t.view, t.format))
                }
            },
            |tid| textures.get(&tid).and_then(|t| t.cube_view.as_ref()),
            |tid| textures.get(&tid).and_then(|t| t.array_view.as_ref()),
            |sid| samplers.get(&sid),
            |bid| buffers.get(&bid),
        );
        if let Some(mat_mut) = self.materials.get_mut(&material_id) {
            mat_mut.override_custom_bind_groups.insert(layout_idx, bg);
        }
    }
}

fn tex_entry(binding: u32, visibility: wgpu::ShaderStages, sample_type: wgpu::TextureSampleType) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility,
        ty: wgpu::BindingType::Texture {
            sample_type,
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn ensure_copy_pipelines(device: &wgpu::Device, atlases: &mut SurfaceCacheAtlases) {
    if atlases.copy_bgl.is_some() {
        return;
    }
    let nf = wgpu::TextureSampleType::Float { filterable: false };
    let copy_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("kernel.sc.copy.bgl"),
        entries: &[
            tex_entry(0, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(1, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(2, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(3, wgpu::ShaderStages::FRAGMENT, wgpu::TextureSampleType::Depth),
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: NonZeroU64::new(COPY_QUAD_STRIDE_BYTES as u64),
                },
                count: None,
            },
            tex_entry(5, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(6, wgpu::ShaderStages::FRAGMENT, nf),
        ],
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("kernel.sc.copy.pl"),
        bind_group_layouts: &[Some(&copy_bgl)],
        immediate_size: 0,
    });
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("kernel.sc.copy.wgsl"),
        source: wgpu::ShaderSource::Wgsl(SURFACE_CACHE_CARD_COPY_WGSL.into()),
    });
    let mk_target = |format: wgpu::TextureFormat| {
        Some(wgpu::ColorTargetState {
            format,
            blend: None,
            write_mask: wgpu::ColorWrites::ALL,
        })
    };
    let prim = wgpu::PrimitiveState {
        topology: wgpu::PrimitiveTopology::TriangleList,
        cull_mode: None,
        ..Default::default()
    };
    if atlases.bc_compression {
        atlases.copy_depth_pipeline =
            Some(device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("kernel.sc.copy_depth.pso"),
                layout: Some(&pl),
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("vs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some("fs_copy_depth"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[mk_target(atlases.depth_format)],
                }),
                primitive: prim,
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            }));
    } else {
        atlases.copy_pipeline =
            Some(device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("kernel.sc.copy.pso"),
                layout: Some(&pl),
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("vs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some("fs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[
                        mk_target(atlases.depth_format),
                        mk_target(atlases.albedo_format),
                        mk_target(atlases.normal_format),
                        mk_target(atlases.emissive_format),
                    ],
                }),
                primitive: prim,
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            }));
    }
    let lit_fmt = atlases.lighting_format;
    atlases.copy_lighting_pipeline =
        Some(device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("kernel.sc.copy_lighting.pso"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs_copy_lighting"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[mk_target(lit_fmt), mk_target(lit_fmt), mk_target(lit_fmt)],
            }),
            primitive: prim,
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        }));
    atlases.copy_bgl = Some(copy_bgl);
}

fn ensure_resample_pipeline(device: &wgpu::Device, atlases: &mut SurfaceCacheAtlases) {
    if atlases.resample_pipeline.is_some() {
        return;
    }
    let nf = wgpu::TextureSampleType::Float { filterable: false };
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("kernel.sc.resample.bgl"),
        entries: &[
            tex_entry(0, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(1, wgpu::ShaderStages::FRAGMENT, nf),
            tex_entry(2, wgpu::ShaderStages::FRAGMENT, nf),
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: NonZeroU64::new(RESAMPLE_QUAD_STRIDE_BYTES as u64),
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: NonZeroU64::new(RESAMPLE_SOURCE_STRIDE_BYTES as u64),
                },
                count: None,
            },
        ],
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("kernel.sc.resample.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("kernel.sc.resample.wgsl"),
        source: wgpu::ShaderSource::Wgsl(SURFACE_CACHE_RESAMPLE_LIGHTING_WGSL.into()),
    });
    let target = Some(wgpu::ColorTargetState {
        format: atlases.lighting_format,
        blend: None,
        write_mask: wgpu::ColorWrites::ALL,
    });
    let pso = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("kernel.sc.resample.pso"),
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs_main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs_main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            targets: &[target.clone(), target],
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleList,
            cull_mode: None,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    });
    atlases.resample_bgl = Some(bgl);
    atlases.resample_pipeline = Some(pso);
}

fn upload_resample_buffers(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    atlases: &mut SurfaceCacheAtlases,
    quad_bytes: &[u8],
    source_bytes: &[u8],
    deferred_buffers: &mut Vec<wgpu::Buffer>,
) {
    let mut rebuild_bg = atlases.resample_bg.is_none();
    let q_need = (quad_bytes.len() as u64).max(RESAMPLE_QUAD_STRIDE_BYTES as u64);
    if atlases.resample_quads_buf.as_ref().is_none_or(|b| b.size() < q_need) {
        let buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.resample_quads"),
                size: q_need.next_power_of_two().max(1024),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        if let Some(old) = atlases.resample_quads_buf.replace(buf) {
            deferred_buffers.push(old);
        }
        rebuild_bg = true;
    }
    let s_need = (source_bytes.len() as u64).max(RESAMPLE_SOURCE_STRIDE_BYTES as u64);
    if atlases.resample_sources_buf.as_ref().is_none_or(|b| b.size() < s_need) {
        let buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.resample_sources"),
                size: s_need.next_power_of_two().max(1024),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        if let Some(old) = atlases.resample_sources_buf.replace(buf) {
            deferred_buffers.push(old);
        }
        rebuild_bg = true;
    }
    if let Some(ref b) = atlases.resample_quads_buf {
        queue.write_buffer(b, 0, quad_bytes);
    }
    if let Some(ref b) = atlases.resample_sources_buf {
        queue.write_buffer(b, 0, source_bytes);
    }
    if rebuild_bg {
        if let (Some(ref bgl), Some(ref qb), Some(ref sb)) = (
            &atlases.resample_bgl,
            &atlases.resample_quads_buf,
            &atlases.resample_sources_buf,
        ) {
            atlases.resample_bg = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("kernel.sc.resample.bg"),
                layout: bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&atlases.direct_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&atlases.indirect_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(&atlases.depth_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: qb.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: sb.as_entire_binding(),
                    },
                ],
            }));
        }
    }
}

fn ensure_bc_compress_pipeline(device: &wgpu::Device, atlases: &mut SurfaceCacheAtlases) {
    if atlases.bc_compress_pipeline.is_some() {
        return;
    }
    let nf = wgpu::TextureSampleType::Float { filterable: false };
    let rw_entry = |binding: u32| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: false },
            has_dynamic_offset: false,
            min_binding_size: NonZeroU64::new(16),
        },
        count: None,
    };
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("kernel.sc.bc_compress.bgl"),
        entries: &[
            tex_entry(0, wgpu::ShaderStages::COMPUTE, nf),
            tex_entry(1, wgpu::ShaderStages::COMPUTE, nf),
            tex_entry(2, wgpu::ShaderStages::COMPUTE, nf),
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: NonZeroU64::new(16),
                },
                count: None,
            },
            rw_entry(4),
            rw_entry(5),
            rw_entry(6),
        ],
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("kernel.sc.bc_compress.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("kernel.sc.bc_compress.wgsl"),
        source: wgpu::ShaderSource::Wgsl(SURFACE_CACHE_CARD_COMPRESS_BC_WGSL.into()),
    });
    let pso = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("kernel.sc.bc_compress.pso"),
        layout: Some(&pl),
        module: &module,
        entry_point: Some("cs_main"),
        compilation_options: wgpu::PipelineCompilationOptions::default(),
        cache: None,
    });
    let mk_bc_buf = |label: &str| {
        create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some(label),
                size: BC_BUF_BYTES,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            },
        )
    };
    let bc_alb = mk_bc_buf("kernel.sc.bc_albedo_buf");
    let bc_nrm = mk_bc_buf("kernel.sc.bc_normal_buf");
    let bc_emi = mk_bc_buf("kernel.sc.bc_emissive_buf");
    let bc_params = create_traceable_buffer(
        device,
        &wgpu::BufferDescriptor {
            label: Some("kernel.sc.bc_params_buf"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        },
    );
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("kernel.sc.bc_compress.bg"),
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&atlases.cap_albedo_view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(&atlases.cap_normal_view),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::TextureView(&atlases.cap_emissive_view),
            },
            wgpu::BindGroupEntry {
                binding: 3,
                resource: bc_params.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 4,
                resource: bc_alb.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 5,
                resource: bc_nrm.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 6,
                resource: bc_emi.as_entire_binding(),
            },
        ],
    });
    atlases.bc_compress_bgl = Some(bgl);
    atlases.bc_compress_pipeline = Some(pso);
    atlases.bc_compress_bg = Some(bg);
    atlases.bc_albedo_buf = Some(bc_alb);
    atlases.bc_normal_buf = Some(bc_nrm);
    atlases.bc_emissive_buf = Some(bc_emi);
    atlases.bc_params_buf = Some(bc_params);
}

#[allow(clippy::too_many_arguments)]
fn upload_capture_transient_buffers(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    atlases: &mut SurfaceCacheAtlases,
    bgl_view: &wgpu::BindGroupLayout,
    bgl_instances: &wgpu::BindGroupLayout,
    view_bytes: &[u8],
    row_bytes: &[u8],
    quad_bytes: &[u8],
    deferred_buffers: &mut Vec<wgpu::Buffer>,
) {
    let view_needed = (view_bytes.len() as u64).max(VIEW_UNIFORM_SLOT_STRIDE as u64);
    if atlases.capture_view_buf.as_ref().is_none_or(|b| b.size() < view_needed) {
        let buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.capture_views"),
                size: view_needed.next_power_of_two().max(64 * 1024),
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.sc.capture_views.bg"),
            layout: bgl_view,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &buf,
                    offset: 0,
                    size: NonZeroU64::new(VIEW_UNIFORM_SLOT_STRIDE as u64),
                }),
            }],
        });
        if let Some(old) = atlases.capture_view_buf.replace(buf) {
            deferred_buffers.push(old);
        }
        atlases.capture_view_bg = Some(bg);
    }
    if let Some(ref buf) = atlases.capture_view_buf {
        queue.write_buffer(buf, 0, view_bytes);
    }

    let rows_needed = (row_bytes.len() as u64).max(16);
    if atlases.capture_rows_buf.as_ref().is_none_or(|b| b.size() < rows_needed) {
        let buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.capture_rows"),
                size: rows_needed.next_power_of_two().max(1024),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.sc.capture_rows.bg"),
            layout: bgl_instances,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: buf.as_entire_binding(),
            }],
        });
        if let Some(old) = atlases.capture_rows_buf.replace(buf) {
            deferred_buffers.push(old);
        }
        atlases.capture_rows_bg = Some(bg);
    }
    if let Some(ref buf) = atlases.capture_rows_buf {
        queue.write_buffer(buf, 0, row_bytes);
    }

    let quads_needed = (quad_bytes.len() as u64).max(COPY_QUAD_STRIDE_BYTES as u64);
    if atlases.copy_quads_buf.as_ref().is_none_or(|b| b.size() < quads_needed) {
        let buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.copy_quads"),
                size: quads_needed.next_power_of_two().max(4096),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let Some(ref copy_bgl) = atlases.copy_bgl else {
            return;
        };
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.sc.copy.bg"),
            layout: copy_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_albedo_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_normal_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_emissive_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_depth_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_direct_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_indirect_view),
                },
            ],
        });
        if let Some(old) = atlases.copy_quads_buf.replace(buf) {
            deferred_buffers.push(old);
        }
        atlases.copy_quads_bg = Some(bg);
    }
    if let Some(ref buf) = atlases.copy_quads_buf {
        queue.write_buffer(buf, 0, quad_bytes);
    }
}

fn encode_resample_lighting_pass(
    encoder: &mut wgpu::CommandEncoder,
    atlases: &SurfaceCacheAtlases,
    resample_quad_count: u32,
) {
    let (Some(ref pso), Some(ref bg)) = (&atlases.resample_pipeline, &atlases.resample_bg) else {
        return;
    };
    let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("kernel.sc.resample_lighting"),
        color_attachments: &[
            Some(wgpu::RenderPassColorAttachment {
                view: &atlases.cap_direct_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            }),
            Some(wgpu::RenderPassColorAttachment {
                view: &atlases.cap_indirect_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            }),
        ],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    rpass.set_pipeline(pso);
    rpass.set_bind_group(0, bg, &[]);
    rpass.draw(0..6, 0..resample_quad_count);
}

fn encode_copy_or_bc_compress_passes(
    encoder: &mut wgpu::CommandEncoder,
    atlases: &SurfaceCacheAtlases,
    captures: &[PendingCardCapture],
    bc_bounds: [u32; 4],
) {
    let Some(ref copy_bg) = atlases.copy_quads_bg else {
        return;
    };
    if atlases.bc_compression {
        if let Some(ref depth_pso) = atlases.copy_depth_pipeline {
            let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.card_copy_depth"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &atlases.depth_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rpass.set_pipeline(depth_pso);
            rpass.set_bind_group(0, copy_bg, &[]);
            rpass.draw(0..6, 0..captures.len() as u32);
        }
        if bc_bounds[2] > 0 && bc_bounds[3] > 0 {
            if let (Some(ref cpso), Some(ref cbg)) =
                (&atlases.bc_compress_pipeline, &atlases.bc_compress_bg)
            {
                let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("kernel.sc.card_compress_bc"),
                    timestamp_writes: None,
                });
                cpass.set_pipeline(cpso);
                cpass.set_bind_group(0, cbg, &[]);
                cpass.dispatch_workgroups(bc_bounds[2].div_ceil(8), bc_bounds[3].div_ceil(8), 1);
            }
            if let (Some(ref bc_alb), Some(ref bc_nrm), Some(ref bc_emi)) = (
                &atlases.bc_albedo_buf,
                &atlases.bc_normal_buf,
                &atlases.bc_emissive_buf,
            ) {
                let bpr = BC_BLOCKS_PER_ROW * 16;
                for cap in captures {
                    let bx = cap.capture_rect.x / 4;
                    let by = cap.capture_rect.y / 4;
                    let offset = u64::from(by * BC_BLOCKS_PER_ROW + bx) * 16;
                    let layout = wgpu::TexelCopyBufferLayout {
                        offset,
                        bytes_per_row: Some(bpr),
                        rows_per_image: Some(BC_BLOCKS_PER_ROW),
                    };
                    let origin = wgpu::Origin3d {
                        x: cap.physical_rect.x,
                        y: cap.physical_rect.y,
                        z: 0,
                    };
                    let extent = wgpu::Extent3d {
                        width: cap.physical_rect.w,
                        height: cap.physical_rect.h,
                        depth_or_array_layers: 1,
                    };
                    for (src_buf, dst_tex) in [
                        (bc_alb, &atlases.albedo_tex),
                        (bc_nrm, &atlases.normal_tex),
                        (bc_emi, &atlases.emissive_tex),
                    ] {
                        encoder.copy_buffer_to_texture(
                            wgpu::TexelCopyBufferInfo {
                                buffer: src_buf,
                                layout,
                            },
                            wgpu::TexelCopyTextureInfo {
                                texture: dst_tex,
                                mip_level: 0,
                                origin,
                                aspect: wgpu::TextureAspect::All,
                            },
                            extent,
                        );
                    }
                }
            }
        }
    } else if let Some(ref copy_pso) = atlases.copy_pipeline {
        let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("kernel.sc.card_copy"),
            color_attachments: &[
                Some(wgpu::RenderPassColorAttachment {
                    view: &atlases.depth_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                }),
                Some(wgpu::RenderPassColorAttachment {
                    view: &atlases.albedo_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                }),
                Some(wgpu::RenderPassColorAttachment {
                    view: &atlases.normal_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                }),
                Some(wgpu::RenderPassColorAttachment {
                    view: &atlases.emissive_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                }),
            ],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        rpass.set_pipeline(copy_pso);
        rpass.set_bind_group(0, copy_bg, &[]);
        rpass.draw(0..6, 0..captures.len() as u32);
    }
}

fn encode_copy_lighting_pass(
    encoder: &mut wgpu::CommandEncoder,
    atlases: &SurfaceCacheAtlases,
    new_capture_count: u32,
) {
    let (Some(ref copy_lit_pso), Some(ref copy_bg)) =
        (&atlases.copy_lighting_pipeline, &atlases.copy_quads_bg)
    else {
        return;
    };
    let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("kernel.sc.card_copy_lighting"),
        color_attachments: &[
            Some(wgpu::RenderPassColorAttachment {
                view: &atlases.direct_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Load,
                    store: wgpu::StoreOp::Store,
                },
            }),
            Some(wgpu::RenderPassColorAttachment {
                view: &atlases.indirect_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Load,
                    store: wgpu::StoreOp::Store,
                },
            }),
            Some(wgpu::RenderPassColorAttachment {
                view: &atlases.final_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Load,
                    store: wgpu::StoreOp::Store,
                },
            }),
        ],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    rpass.set_pipeline(copy_lit_pso);
    rpass.set_bind_group(0, copy_bg, &[]);
    rpass.draw(0..6, 0..new_capture_count);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface_cache::{
        compute_card_uv_rect, decompose_world_transform, shuffle_card_axes_abs, CARD_AXIS_FRAMES,
    };

    fn mul_mat4_vec4(m: &[f32; 16], v: [f32; 4]) -> [f32; 4] {
        [
            m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
            m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
            m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
            m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
        ]
    }

    #[test]
    fn card_capture_ortho_round_trips_uv_and_depth_across_all_six_axes() {
        // Non-trivial rotated + translated + non-uniformly scaled object.
        let angle = 0.63f32;
        let (s, c) = angle.sin_cos();
        let world_m: [f32; 16] = [
            2.0 * c,
            0.0,
            2.0 * s,
            0.0,
            0.0,
            3.0,
            0.0,
            0.0,
            -1.5 * s,
            0.0,
            1.5 * c,
            0.0,
            4.2,
            -1.7,
            2.5,
            1.0,
        ];
        let (basis, _scale, origin) = decompose_world_transform(&world_m);
        let scaled_extent = [2.05, 3.05, 1.55];

        for frame in &CARD_AXIS_FRAMES {
            let local_ext = shuffle_card_axes_abs(scaled_extent, frame.packed_axes);
            let wx = [
                basis[0][0] * frame.axis_x[0]
                    + basis[1][0] * frame.axis_x[1]
                    + basis[2][0] * frame.axis_x[2],
                basis[0][1] * frame.axis_x[0]
                    + basis[1][1] * frame.axis_x[1]
                    + basis[2][1] * frame.axis_x[2],
                basis[0][2] * frame.axis_x[0]
                    + basis[1][2] * frame.axis_x[1]
                    + basis[2][2] * frame.axis_x[2],
            ];
            let wy = [
                basis[0][0] * frame.axis_y[0]
                    + basis[1][0] * frame.axis_y[1]
                    + basis[2][0] * frame.axis_y[2],
                basis[0][1] * frame.axis_y[0]
                    + basis[1][1] * frame.axis_y[1]
                    + basis[2][1] * frame.axis_y[2],
                basis[0][2] * frame.axis_y[0]
                    + basis[1][2] * frame.axis_y[1]
                    + basis[2][2] * frame.axis_y[2],
            ];
            let wz = [
                basis[0][0] * frame.axis_z[0]
                    + basis[1][0] * frame.axis_z[1]
                    + basis[2][0] * frame.axis_z[2],
                basis[0][1] * frame.axis_z[0]
                    + basis[1][1] * frame.axis_z[1]
                    + basis[2][1] * frame.axis_z[2],
                basis[0][2] * frame.axis_z[0]
                    + basis[1][2] * frame.axis_z[1]
                    + basis[2][2] * frame.axis_z[2],
            ];
            // Test both full-card (1x1) and tiled (2x2) sub-page UV rect.
            for (pages_x, pages_y, px, py) in [(1, 1, 0, 0), (2, 2, 1, 0)] {
                let uv_rect = compute_card_uv_rect(px, py, pages_x, pages_y);
                let (view_mat, view_proj, _cam) =
                    compute_card_capture_matrices(origin, wx, wy, wz, local_ext, uv_rect);

                // Pick a point at known page UV (0.25, 0.75) and card linear depth 0.30.
                let page_u = 0.25f32;
                let page_v = 0.75f32;
                let card_u = uv_rect[0] + page_u * (uv_rect[2] - uv_rect[0]);
                let card_v = uv_rect[1] + page_v * (uv_rect[3] - uv_rect[1]);
                let linear_depth = 0.30f32;

                let lx = (card_u * 2.0 - 1.0) * local_ext[0];
                let ly = (1.0 - card_v * 2.0) * local_ext[1];
                let lz = (1.0 - 2.0 * linear_depth) * local_ext[2];
                let world_p = [
                    origin[0] + wx[0] * lx + wy[0] * ly + wz[0] * lz,
                    origin[1] + wx[1] * lx + wy[1] * ly + wz[1] * lz,
                    origin[2] + wx[2] * lx + wy[2] * ly + wz[2] * lz,
                ];

                let clip = mul_mat4_vec4(&view_proj, [world_p[0], world_p[1], world_p[2], 1.0]);
                assert!((clip[3] - 1.0).abs() < 1e-5);
                let ndc_x = clip[0];
                let ndc_y = clip[1];
                let hw_depth = clip[2];
                let got_page_u = ndc_x * 0.5 + 0.5;
                let got_page_v = 0.5 - ndc_y * 0.5;
                let got_linear_depth = 1.0 - hw_depth;

                assert!(
                    (got_page_u - page_u).abs() < 1e-4,
                    "axis {} page_u mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_page_u,
                    page_u
                );
                assert!(
                    (got_page_v - page_v).abs() < 1e-4,
                    "axis {} page_v mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_page_v,
                    page_v
                );
                assert!(
                    (got_linear_depth - linear_depth).abs() < 1e-4,
                    "axis {} linear_depth mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_linear_depth,
                    linear_depth
                );

                // Also verify normal transform via view_mat maps world_axis_z -> (0, 0, +1).
                let card_n = mul_mat4_vec4(&view_mat, [wz[0], wz[1], wz[2], 0.0]);
                assert!(
                    card_n[0].abs() < 1e-4
                        && card_n[1].abs() < 1e-4
                        && (card_n[2] - 1.0).abs() < 1e-4
                );
            }
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn p0b_gpu_bc5_bc6h_bc7_and_resample_lighting_roundtrip() {
        use crate::surface_cache::{
            LightingResampleSource, PhysicalRect, SurfaceCachePrepareRequest,
        };
        use forgeax_render_kernel_core::scene::RetainedRenderScene;
        use std::collections::HashMap;

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let caps = exec.surface_cache_format_caps();
        let meshes = crate::executor::SlotVec::new();
        let scene = RetainedRenderScene::new();
        let req = SurfaceCachePrepareRequest {
            atlas_size: 256,
            default_card_shader_id: 1,
            camera_pos: [0.0; 3],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
            custom_wpo_shader_by_material: HashMap::new(),
        };
        let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene,
            &req,
            1,
            caps,
            &mut exec.frame_batch,
        );
        let atlases = exec.surface_cache.atlases.as_mut().expect("atlases");
        let device = &exec.device;
        let queue = &exec.queue;
        ensure_copy_pipelines(device, atlases);
        ensure_resample_pipeline(device, atlases);
        if atlases.bc_compression {
            ensure_bc_compress_pipeline(device, atlases);
        }

        // Seed transient capture atlas with known Albedo=(0.8,0.4,0.2), Normal=(0.75,0.25), Emissive=(6.0,2.0,0.5), Depth=0.5.
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.bc_roundtrip.seed"),
        });
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("test.bc_roundtrip.seed_cap"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.8,
                                g: 0.4,
                                b: 0.2,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_normal_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.75,
                                g: 0.25,
                                b: 0.0,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_emissive_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 6.0,
                                g: 2.0,
                                b: 0.5,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &atlases.cap_depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.5),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        // Seed persistent lighting atlases with Direct=(3.0,1.5,0.5), Indirect=(1.0,2.0,0.25) and Depth=0.5.
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("test.bc_roundtrip.seed_lit"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.direct_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 3.0,
                                g: 1.5,
                                b: 0.5,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.indirect_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 1.0,
                                g: 2.0,
                                b: 0.25,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.depth_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.5,
                                g: 0.0,
                                b: 0.0,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }

        // Upload 1 resample quad (old 16x16 @ (0,0) -> new 32x32 @ (32,0)) and 1 copy quad.
        let mut rq = Vec::new();
        let inv_cap = 1.0 / (SC_CAPTURE_ATLAS_SIZE as f32);
        let cx0 = (32.0 * inv_cap) * 2.0 - 1.0;
        let cx1 = (64.0 * inv_cap) * 2.0 - 1.0;
        let cy_top = 1.0;
        let cy_bot = 1.0 - (32.0 * inv_cap) * 2.0;
        for v in [cx0, cy_bot, cx1, cy_top, 0.0f32, 0.0, 1.0, 1.0] {
            rq.extend_from_slice(&v.to_le_bytes());
        }
        for u in [0u32, 1, 256, 0] {
            rq.extend_from_slice(&u.to_le_bytes());
        }
        let mut rs = Vec::new();
        for v in [0.0f32, 0.0, 16.0, 16.0, 0.0, 0.0, 1.0, 1.0] {
            rs.extend_from_slice(&v.to_le_bytes());
        }
        let mut deferred = Vec::new();
        upload_resample_buffers(device, queue, atlases, &rq, &rs, &mut deferred);

        let inv_atlas = 1.0 / 256.0f32;
        let dx0 = (32.0 * inv_atlas) * 2.0 - 1.0;
        let dx1 = (64.0 * inv_atlas) * 2.0 - 1.0;
        let dy_top = 1.0;
        let dy_bot = 1.0 - (32.0 * inv_atlas) * 2.0;
        let mut quad_bytes = Vec::new();
        for v in [
            dx0, dy_bot, dx1, dy_top, 32.0f32, 0.0, 32.0, 32.0, 32.0, 0.0, 64.0, 32.0, 1.0, 0.0,
            0.0, 0.0,
        ] {
            quad_bytes.extend_from_slice(&v.to_le_bytes());
        }
        let copy_buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("test.copy_quads"),
                size: 256,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        queue.write_buffer(&copy_buf, 0, &quad_bytes);
        atlases.copy_quads_bg = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.copy.bg"),
            layout: atlases.copy_bgl.as_ref().unwrap(),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_albedo_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_normal_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_emissive_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_depth_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: copy_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_direct_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::TextureView(&atlases.cap_indirect_view),
                },
            ],
        }));
        atlases.copy_quads_buf = Some(copy_buf);
        if let Some(ref pbuf) = atlases.bc_params_buf {
            let mut pb = [0u8; 16];
            for (i, u) in [8u32, 0, 8, 8].iter().enumerate() {
                pb[i * 4..i * 4 + 4].copy_from_slice(&u.to_le_bytes());
            }
            queue.write_buffer(pbuf, 0, &pb);
        }

        let cap = PendingCardCapture {
            scene_row: 0,
            batch_offset: None,
            mesh_id: 0,
            skin_slot: 0,
            material_id: 0,
            material_queue: 2000,
            card_shader_id: 1,
            render_state_bits: 0,
            vertex_layout_id: 0,
            submeshes: Vec::new(),
            capture_rect: PhysicalRect {
                x: 32,
                y: 0,
                w: 32,
                h: 32,
                backing_page: 0,
                bin_slot: 0,
            },
            physical_rect: PhysicalRect {
                x: 32,
                y: 0,
                w: 32,
                h: 32,
                backing_page: 0,
                bin_slot: 0,
            },
            card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            world_origin: [0.0; 3],
            world_axis_x: [1.0, 0.0, 0.0],
            world_axis_y: [0.0, 1.0, 0.0],
            world_axis_z: [0.0, 0.0, 1.0],
            local_extent: [1.0; 3],
            cached_pre_exposure: 1.0,
            elapsed_seconds: 0.0,
            is_recapture: false,
            gpu_page_index: 0,
            resample_sources: vec![LightingResampleSource {
                old_phys_rect: [0.0, 0.0, 16.0, 16.0],
                old_card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            }],
        };

        encode_resample_lighting_pass(&mut enc, atlases, 1);
        encode_copy_or_bc_compress_passes(&mut enc, atlases, &[cap], [8, 0, 8, 8]);
        encode_copy_lighting_pass(&mut enc, atlases, 1);

        // Read back texel (40, 8) from all 6 persistent atlases via a tiny compute shader!
        let read_wgsl = r#"
@group(0) @binding(0) var t_alb: texture_2d<f32>;
@group(0) @binding(1) var t_nrm: texture_2d<f32>;
@group(0) @binding(2) var t_emi: texture_2d<f32>;
@group(0) @binding(3) var t_dir: texture_2d<f32>;
@group(0) @binding(4) var t_ind: texture_2d<f32>;
@group(0) @binding(5) var t_fin: texture_2d<f32>;
@group(0) @binding(6) var<storage, read_write> out_v: array<vec4<f32>, 6>;
@compute @workgroup_size(1, 1, 1)
fn main() {
  let c = vec2<i32>(40, 8);
  out_v[0] = textureLoad(t_alb, c, 0);
  out_v[1] = textureLoad(t_nrm, c, 0);
  out_v[2] = textureLoad(t_emi, c, 0);
  out_v[3] = textureLoad(t_dir, c, 0);
  out_v[4] = textureLoad(t_ind, c, 0);
  out_v[5] = textureLoad(t_fin, c, 0);
}
"#;
        let rmod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test.sc.readback"),
            source: wgpu::ShaderSource::Wgsl(read_wgsl.into()),
        });
        let rpso = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("test.sc.readback.pso"),
            layout: None,
            module: &rmod,
            entry_point: Some("main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let out_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.sc.readback.out"),
            size: 6 * 16,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.sc.readback.staging"),
            size: 6 * 16,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let rbg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.sc.readback.bg"),
            layout: &rpso.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&atlases.albedo_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&atlases.normal_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&atlases.emissive_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&atlases.direct_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(&atlases.indirect_view),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(&atlases.final_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });
        {
            let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("test.sc.readback.pass"),
                timestamp_writes: None,
            });
            cp.set_pipeline(&rpso);
            cp.set_bind_group(0, &rbg, &[]);
            cp.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&out_buf, 0, &staging, 0, 6 * 16);
        queue.submit([enc.finish()]);
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range().unwrap();
        let floats: Vec<f32> = data
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        drop(data);
        staging.unmap();

        let err = pollster::block_on(scope.pop());
        assert!(err.is_none(), "GPU validation error: {err:?}");

        let alb = &floats[0..4];
        let nrm = &floats[4..8];
        let emi = &floats[8..12];
        let dir = &floats[12..16];
        let ind = &floats[16..20];
        let fin = &floats[20..24];
        assert!(
            (alb[0] - 0.8).abs() < 0.03
                && (alb[1] - 0.4).abs() < 0.03
                && (alb[2] - 0.2).abs() < 0.03,
            "BC7 albedo decode mismatch (bc={}): {alb:?}",
            caps.bc_compression
        );
        assert!(
            (nrm[0] - 0.75).abs() < 0.02 && (nrm[1] - 0.25).abs() < 0.02,
            "BC5 normal decode mismatch (bc={}): {nrm:?}",
            caps.bc_compression
        );
        assert!(
            (emi[0] - 6.0).abs() < 0.15
                && (emi[1] - 2.0).abs() < 0.15
                && (emi[2] - 0.5).abs() < 0.1,
            "BC6H emissive decode mismatch (bc={}): {emi:?}",
            caps.bc_compression
        );
        assert!(
            (dir[0] - 3.0).abs() < 0.1 && (dir[1] - 1.5).abs() < 0.1 && (dir[2] - 0.5).abs() < 0.1,
            "Resampled direct lighting mismatch: {dir:?}"
        );
        assert!(
            (ind[0] - 1.0).abs() < 0.1
                && (ind[1] - 2.0).abs() < 0.1
                && (ind[2] - 0.25).abs() < 0.1,
            "Resampled indirect lighting mismatch: {ind:?}"
        );
        let expected_fin_r = (3.0 + 1.0) * (0.8 * 0.8 / std::f32::consts::PI) + 6.0;
        let expected_fin_g = (1.5 + 2.0) * (0.4 * 0.4 / std::f32::consts::PI) + 2.0;
        let expected_fin_b = (0.5 + 0.25) * (0.2 * 0.2 / std::f32::consts::PI) + 0.5;
        assert!(
            (fin[0] - expected_fin_r).abs() < 0.15
                && (fin[1] - expected_fin_g).abs() < 0.15
                && (fin[2] - expected_fin_b).abs() < 0.15,
            "Combined resampled final lighting mismatch: got {fin:?}, expected ({expected_fin_r}, {expected_fin_g}, {expected_fin_b})"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn skinned_card_capture_wgsl_specialization_validates_on_gpu() {
        let Ok(exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let minimal_card_wgsl = r#"
struct ViewUniform { view_proj: mat4x4<f32>, };
struct ObjectRecord { world: mat4x4<f32>, params0: vec4<f32>, params1: vec4<f32>, };
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<ObjectRecord>;
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_n: vec3<f32>,
  @location(1) world_t: vec4<f32>,
};
@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  let c0 = (obj.world)[0].xyz;
  let c1 = (obj.world)[1].xyz;
  let c2 = (obj.world)[2].xyz;
  out.world_n = normalize(cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z);
  out.world_t = vec4<f32>(normalize((obj.world * vec4<f32>(tangent.xyz, 0.0)).xyz), tangent.w);
  let _uv = uv;
  return out;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.world_n * 0.5 + 0.5, 1.0);
}
"#;
        for (joints_u32, packed14) in [(false, false), (true, true)] {
            let specialized = specialize_card_capture_wgsl_for_skinning(
                minimal_card_wgsl,
                joints_u32,
                packed14,
            )
            .expect("specialize skinned card capture WGSL");
            assert!(specialized.contains("s_skin_joints"));
            assert!(specialized.contains("skin_mat"));
            let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
            let _module = exec
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("test.sc.skinned_card_capture"),
                    source: wgpu::ShaderSource::Wgsl(specialized.into()),
                });
            let err = pollster::block_on(scope.pop());
            assert!(
                err.is_none(),
                "skinned card capture WGSL (u32={joints_u32}, packed14={packed14}) failed validation: {err:?}"
            );
        }
    }
}
