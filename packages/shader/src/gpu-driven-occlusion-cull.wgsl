// Two-phase GPU-driven frustum + Reverse-Z HZB occlusion culling compute shader.
// Supports both deferred visible-surface (`boundsMode == 0`, indexed via `obj.params1.w`)
// and general scene-row GPU-driven occlusion culling (`boundsMode == 1`, indexed directly
// by scene row `obj_idx`) without adding any vertex-stage storage buffers (Android Vulkan <= 4).
//
// `s_occluded_flags` layout (`array<atomic<u32>>`):
//   [0] = earlyVisibleDraws
//   [1] = earlyCulledDraws
//   [2] = lateDisoccludedDraws
//   [3] = lateOccludedDraws
//   [4 + idx] = per-draw occluded flag (1u = skipped in early, re-test in late)

struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};

struct PrevObjectTemporalGpu {
  prev_world: mat4x4<f32>,
  bounds_min: vec4<f32>,
  bounds_max: vec4<f32>,
  temporal_meta: vec4<u32>,
};

struct GBufferCullUniform {
  view_proj: mat4x4<f32>,
  prev_view_proj: mat4x4<f32>,
  hzb_dims: vec4<u32>,
  flags: vec4<u32>,
};

struct GBufferIndirectDraw {
  index_count: u32,
  instance_count: u32,
  first_index: u32,
  base_vertex: u32,
  first_instance: u32,
};

@group(0) @binding(0) var<uniform> u_cull: GBufferCullUniform;
@group(0) @binding(1) var<storage, read> s_templates: array<GBufferIndirectDraw>;
@group(0) @binding(2) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(3) var<storage, read> s_instance_rows: array<u32>;
@group(0) @binding(4) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;
@group(0) @binding(5) var<storage, read_write> s_occluded_flags: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_out_indirect: array<GBufferIndirectDraw>;
@group(0) @binding(7) var t_hzb: texture_2d<f32>;

const CULL_COUNTER_WORDS: u32 = 4u;
const COUNTER_EARLY_VISIBLE: u32 = 0u;
const COUNTER_EARLY_CULLED: u32 = 1u;
const COUNTER_LATE_DISOCCLUDED: u32 = 2u;
const COUNTER_LATE_OCCLUDED: u32 = 3u;

fn aabb_intersects_frustum(
  vp: mat4x4<f32>,
  world: mat4x4<f32>,
  bmin: vec3<f32>,
  bmax: vec3<f32>,
) -> bool {
  let local_center = (bmin + bmax) * 0.5;
  let local_extent = (bmax - bmin) * 0.5;
  let world_center = (world * vec4<f32>(local_center, 1.0)).xyz;
  let world_extent =
    abs(world[0].xyz) * local_extent.x +
    abs(world[1].xyz) * local_extent.y +
    abs(world[2].xyz) * local_extent.z;

  let r0 = vec4<f32>(vp[0].x, vp[1].x, vp[2].x, vp[3].x);
  let r1 = vec4<f32>(vp[0].y, vp[1].y, vp[2].y, vp[3].y);
  let r2 = vec4<f32>(vp[0].z, vp[1].z, vp[2].z, vp[3].z);
  let r3 = vec4<f32>(vp[0].w, vp[1].w, vp[2].w, vp[3].w);

  var planes: array<vec4<f32>, 6>;
  planes[0] = r3 + r0; // Left
  planes[1] = r3 - r0; // Right
  planes[2] = r3 + r1; // Bottom
  planes[3] = r3 - r1; // Top
  planes[4] = r2;      // Far (Reverse-Z: z >= 0) / Near (Forward-Z: z >= 0)
  planes[5] = r3 - r2; // Near (Reverse-Z: z <= w) / Far (Forward-Z: z <= w)

  for (var i = 0u; i < 6u; i = i + 1u) {
    let p = planes[i];
    let radius = dot(abs(p.xyz), world_extent);
    if (dot(p.xyz, world_center) + p.w < -radius) {
      return false;
    }
  }
  return true;
}

fn hzb_box_visible(
  vp_mat: mat4x4<f32>,
  world_mat: mat4x4<f32>,
  bmin: vec3<f32>,
  bmax: vec3<f32>,
) -> bool {
  var min_uv = vec2<f32>(1.0, 1.0);
  var max_uv = vec2<f32>(0.0, 0.0);
  var max_z = 0.0;
  for (var c = 0u; c < 8u; c = c + 1u) {
    let corner = vec3<f32>(
      select(bmin.x, bmax.x, (c & 1u) != 0u),
      select(bmin.y, bmax.y, (c & 2u) != 0u),
      select(bmin.z, bmax.z, (c & 4u) != 0u),
    );
    let clip = vp_mat * (world_mat * vec4<f32>(corner, 1.0));
    if (clip.w <= 1e-4) {
      return true;
    }
    let ndc = clip.xyz / clip.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    min_uv = min(min_uv, uv);
    max_uv = max(max_uv, uv);
    max_z = max(max_z, ndc.z);
  }
  if (max_z >= 1.0) {
    return true;
  }
  if (max_uv.x < 0.0 || min_uv.x > 1.0 || max_uv.y < 0.0 || min_uv.y > 1.0 || max_z <= 0.0) {
    return false;
  }
  let dims = vec2<f32>(f32(u_cull.hzb_dims.x), f32(u_cull.hzb_dims.y));
  let pad = 1.0 / max(dims, vec2<f32>(1.0));
  let cmin = clamp(min_uv - pad, vec2<f32>(0.0), vec2<f32>(1.0));
  let cmax = clamp(max_uv + pad, vec2<f32>(0.0), vec2<f32>(1.0));
  let span_px = max((cmax.x - cmin.x) * dims.x, (cmax.y - cmin.y) * dims.y);
  let max_mip = max(0, i32(u_cull.hzb_dims.z) - 1);
  var mip = clamp(i32(floor(log2(max(span_px, 1.0)))), 0, max_mip);
  var p0 = vec2<i32>(0);
  var p1 = vec2<i32>(0);
  loop {
    let mip_w = max(1, i32(u_cull.hzb_dims.x >> u32(mip)));
    let mip_h = max(1, i32(u_cull.hzb_dims.y >> u32(mip)));
    let mip_f = vec2<f32>(f32(mip_w), f32(mip_h));
    p0 = clamp(vec2<i32>(floor(cmin * mip_f)), vec2<i32>(0), vec2<i32>(mip_w - 1, mip_h - 1));
    p1 = clamp(vec2<i32>(floor(cmax * mip_f)), vec2<i32>(0), vec2<i32>(mip_w - 1, mip_h - 1));
    if ((p1.x - p0.x <= 1 && p1.y - p0.y <= 1) || mip >= max_mip) {
      break;
    }
    mip = mip + 1;
  }
  var hzb_min = 1.0;
  for (var ty = p0.y; ty <= p1.y; ty = ty + 1) {
    for (var tx = p0.x; tx <= p1.x; tx = tx + 1) {
      let sample = textureLoad(t_hzb, vec2<i32>(tx, ty), mip).r;
      hzb_min = min(hzb_min, sample);
    }
  }
  // Reverse-Z: nearer = larger Z. Box is visible if its nearest Z >= farthest occluder in tile.
  return max_z + 1e-5 >= hzb_min;
}

@compute @workgroup_size(64, 1, 1)
fn cs_gbuffer_cull(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u_cull.hzb_dims.w) {
    return;
  }
  var draw = s_templates[idx];
  let phase = u_cull.flags.x; // 0 = early, 1 = late
  let prev_hzb_valid = u_cull.flags.y != 0u;
  let bounds_mode = u_cull.flags.z; // 0 = visible-surface candidate index, 1 = direct scene row
  let frustum_enabled = u_cull.flags.w != 0u;
  let flag_slot = CULL_COUNTER_WORDS + idx;

  if (phase == 1u) {
    if (atomicLoad(&s_occluded_flags[flag_slot]) == 0u) {
      draw.instance_count = 0u;
      s_out_indirect[idx] = draw;
      return;
    }
  }

  let bounds_len = arrayLength(&s_prev_objects);
  let inst_count = draw.instance_count;
  var any_in_curr_frustum = false;
  var any_visible = false;

  for (var i = 0u; i < inst_count; i = i + 1u) {
    let obj_idx = s_instance_rows[draw.first_instance + i];
    let obj = s_objects[obj_idx];

    var bounds_idx = 0u;
    var has_bounds = false;
    var allow_frustum = frustum_enabled;
    var bypass_occlusion = false;

    if (bounds_mode == 0u) {
      let vs_cand = u32(max(obj.params1.w, 0.0) + 0.5);
      if (vs_cand > 0u && vs_cand < bounds_len) {
        bounds_idx = vs_cand;
        has_bounds = true;
      }
    } else if (obj_idx < bounds_len) {
      bounds_idx = obj_idx;
      let bounds_flags = s_prev_objects[bounds_idx].temporal_meta.x;
      has_bounds = (bounds_flags & 1u) != 0u;
      allow_frustum = allow_frustum && ((bounds_flags & 2u) != 0u);
      bypass_occlusion = (bounds_flags & 4u) != 0u;
    }

    if (!has_bounds) {
      any_in_curr_frustum = true;
      any_visible = true;
      break;
    }

    let prev_obj = s_prev_objects[bounds_idx];
    let bmin = prev_obj.bounds_min.xyz;
    let bmax = prev_obj.bounds_max.xyz;
    if (bmax.x < bmin.x || bmax.y < bmin.y || bmax.z < bmin.z) {
      any_in_curr_frustum = true;
      any_visible = true;
      break;
    }

    if (allow_frustum && !aabb_intersects_frustum(u_cull.view_proj, obj.world, bmin, bmax)) {
      continue;
    }
    any_in_curr_frustum = true;

    if (bypass_occlusion || (phase == 0u && !prev_hzb_valid)) {
      any_visible = true;
      break;
    }

    var world_mat = obj.world;
    var vp_mat = u_cull.view_proj;
    if (phase == 0u) {
      world_mat = prev_obj.prev_world;
      vp_mat = u_cull.prev_view_proj;
    }

    if (hzb_box_visible(vp_mat, world_mat, bmin, bmax)) {
      any_visible = true;
      break;
    }
  }

  if (phase == 0u) {
    if (any_visible) {
      atomicStore(&s_occluded_flags[flag_slot], 0u);
      atomicAdd(&s_occluded_flags[COUNTER_EARLY_VISIBLE], 1u);
    } else {
      // Only re-test in late pass if the object is inside the current view frustum.
      atomicStore(&s_occluded_flags[flag_slot], select(0u, 1u, any_in_curr_frustum));
      atomicAdd(&s_occluded_flags[COUNTER_EARLY_CULLED], 1u);
      draw.instance_count = 0u;
    }
  } else {
    if (any_visible) {
      atomicAdd(&s_occluded_flags[COUNTER_LATE_DISOCCLUDED], 1u);
    } else {
      atomicAdd(&s_occluded_flags[COUNTER_LATE_OCCLUDED], 1u);
      draw.instance_count = 0u;
    }
  }
  s_out_indirect[idx] = draw;
}
