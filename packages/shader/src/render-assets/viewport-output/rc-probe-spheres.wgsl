
// DynamicGiVisualizeRadianceCache-style 3D world-space sparse probe sphere overlay.
// Renders instanced camera-facing billboard quads directly from the physical sparse probe pool
// (`rc_meta[0..maxProbes]`), culling free/invalid probes, applying exact analytic ray-sphere
// intersection, Reverse-Z scene depth occlusion, and hardware depth write for sphere-vs-sphere occlusion.

struct RcSpheresUniforms {
  view_proj: mat4x4<f32>,
  // xyz = camera world pos, w = sphere radius scale (fraction of cell spacing)
  cam_pos_radius: vec4<f32>,
  // xyz = camera up hint (world space), w = near plane
  cam_up_near: vec4<f32>,
  // x = width, y = height, z = manualExposure, w = 0
  dims_exposure: vec4<f32>,
};

struct RcParamsUniform {
  clipmap_origin: array<vec4<f32>, 4>,
  prev_clipmap_origin: array<vec4<f32>, 4>,
  params0: vec4<u32>,
  params1: vec4<u32>,
  params2: vec4<u32>,
  params3: vec4<f32>,
  params4: vec4<u32>,
  params5: vec4<u32>,
};

struct RcProbeMeta {
  world_cell_level: vec4<i32>,
  world_offset_valid: vec4<f32>,
  frames: vec4<u32>,
  reserved: vec4<u32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) @interpolate(flat) probe_center: vec3<f32>,
  @location(2) @interpolate(flat) radius: f32,
  @location(3) @interpolate(flat) probe_idx: u32,
};

struct FsOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@group(0) @binding(0) var<uniform> u_sp: RcSpheresUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcParamsUniform;
@group(0) @binding(2) var<uniform> u_ae: vec4<f32>;
#ifdef MSAA_DEPTH
@group(0) @binding(3) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(3) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(4) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(5) var t_rc_final_rad: texture_2d<f32>;

fn sp_aces_preview(x: vec3<f32>) -> vec3<f32> {
  let v = max(x, vec3<f32>(0.0));
  return saturate((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14));
}

fn sp_equi_area_encode(dir_in: vec3<f32>) -> vec2<f32> {
  let dir = normalize(dir_in);
  let ad = abs(dir);
  let r = sqrt(max(1.0 - ad.z, 0.0));
  let x = min(ad.x, ad.y) / (max(ad.x, ad.y) + 1e-20);
  const t1: f32 = 0.000004067585662467885;
  const t2: f32 = 0.6362265452740161;
  const t3: f32 = 0.006157201789828021;
  const t4: f32 = -0.24733373328126894;
  const t5: f32 = 0.08817706647753163;
  const t6: f32 = 0.04190388180291657;
  const t7: f32 = -0.02513909723434835;
  var phi = t6 + t7 * x;
  phi = t5 + phi * x;
  phi = t4 + phi * x;
  phi = t3 + phi * x;
  phi = t2 + phi * x;
  phi = t1 + phi * x;
  phi = select(phi, 1.0 - phi, ad.x < ad.y);
  var uv = vec2<f32>(r - phi * r, phi * r);
  if (dir.z < 0.0) {
    uv = vec2<f32>(1.0 - uv.y, 1.0 - uv.x);
  }
  uv.x *= select(1.0, -1.0, dir.x < 0.0);
  uv.y *= select(1.0, -1.0, dir.y < 0.0);
  return saturate(uv * 0.5 + vec2<f32>(0.5));
}

fn sp_sample_rc_final_rad(probe_idx: u32, dir: vec3<f32>) -> vec3<f32> {
  let pool_w = max(u_rc.params2.z, 1u);
  let pool_shift = u_rc.params2.w;
  let pool_coord = vec2<f32>(f32(probe_idx & (pool_w - 1u)), f32(probe_idx >> pool_shift));
  let oct_res = f32(u_rc.params0.w);
  let border_res = u_rc.params3.y; // oct_res + 2 * RC_FINAL_RAD_BORDER
  let border = max((border_res - oct_res) * 0.5, 1.0);
  let oct_uv = sp_equi_area_encode(dir);
  let f = pool_coord * border_res + vec2<f32>(border) + oct_uv * oct_res - vec2<f32>(0.5);
  let dims = vec2<i32>(textureDimensions(t_rc_final_rad, 0));
  let max_px = dims - vec2<i32>(1);
  let base = vec2<i32>(floor(f));
  let frac = saturate(fract(f));
  let p00 = textureLoad(t_rc_final_rad, clamp(base, vec2<i32>(0), max_px), 0);
  let p10 = textureLoad(t_rc_final_rad, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), max_px), 0);
  let p01 = textureLoad(t_rc_final_rad, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), max_px), 0);
  let p11 = textureLoad(t_rc_final_rad, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), max_px), 0);
  return max(mix(mix(p00.rgb, p10.rgb, frac.x), mix(p01.rgb, p11.rgb, frac.x), frac.y), vec3<f32>(0.0));
}

fn cull_vertex() -> VsOut {
  return VsOut(vec4<f32>(2.0, 2.0, 0.0, 1.0), vec3<f32>(0.0), vec3<f32>(0.0), 0.0, 0u);
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  if (u_rc.params2.y == 0u || iid >= u_rc.params0.z) {
    return cull_vertex();
  }
  let pm = rc_meta[iid];
  if (pm.frames.z == 0u || pm.world_offset_valid.w < 0.5) {
    return cull_vertex();
  }
  let level = u32(clamp(pm.world_cell_level.w, 0, 3));
  let spacing = max(u_rc.clipmap_origin[level].w, 1e-3);
  let probe_center = (vec3<f32>(pm.world_cell_level.xyz) + vec3<f32>(0.5)) * spacing + pm.world_offset_valid.xyz;

  let radius = spacing * max(u_sp.cam_pos_radius.w, 0.02);
  let to_probe = probe_center - u_sp.cam_pos_radius.xyz;
  let dist = length(to_probe);
  if (dist <= radius * 1.35 + max(u_sp.cam_up_near.w, 0.05)) {
    return cull_vertex();
  }

  let fwd = to_probe / dist;
  var up_hint = u_sp.cam_up_near.xyz;
  if (abs(dot(fwd, up_hint)) > 0.98) {
    up_hint = vec3<f32>(1.0, 0.0, 0.0);
  }
  let right = normalize(cross(up_hint, fwd));
  let up = cross(fwd, right);

  let sin_a = min(radius / dist, 0.92);
  let half_ext = (radius / sqrt(max(1.0 - sin_a * sin_a, 0.08))) * 1.08;

  var corner = vec2<f32>(-1.0, -1.0);
  switch (vid) {
    case 0u: { corner = vec2<f32>(-1.0, -1.0); }
    case 1u: { corner = vec2<f32>(1.0, -1.0); }
    case 2u: { corner = vec2<f32>(1.0, 1.0); }
    case 3u: { corner = vec2<f32>(-1.0, -1.0); }
    case 4u: { corner = vec2<f32>(1.0, 1.0); }
    default: { corner = vec2<f32>(-1.0, 1.0); }
  }

  let world_pos = (probe_center - fwd * radius) + (right * corner.x + up * corner.y) * half_ext;
  let clip_pos = u_sp.view_proj * vec4<f32>(world_pos, 1.0);
  return VsOut(clip_pos, world_pos, probe_center, radius, iid);
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  let ro = u_sp.cam_pos_radius.xyz;
  let rd = normalize(in.world_pos - ro);
  let oc = ro - in.probe_center;
  let b = dot(oc, rd);
  let c = dot(oc, oc) - in.radius * in.radius;
  let disc = b * b - c;
  if (disc < 0.0) {
    discard;
  }
  let t_hit = -b - sqrt(disc);
  if (t_hit <= 0.0) {
    discard;
  }
  let hit_pos = ro + rd * t_hit;
  let hit_clip = u_sp.view_proj * vec4<f32>(hit_pos, 1.0);
  if (hit_clip.w <= 1e-5) {
    discard;
  }
  let hit_z = hit_clip.z / hit_clip.w;
  if (hit_z <= 0.0 || hit_z >= 1.0) {
    discard;
  }

#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let uv = in.pos.xy / max(u_sp.dims_exposure.xy, vec2<f32>(1.0));
  let d_px = clamp(vec2<i32>(floor(uv * vec2<f32>(d_dims))), vec2<i32>(0), d_dims - vec2<i32>(1));
  let scene_z = textureLoad(t_depth, d_px, 0);
  if (hit_z < scene_z) {
    discard;
  }

  let sphere_n = normalize(hit_pos - in.probe_center);
  let rad = sp_sample_rc_final_rad(in.probe_idx, sphere_n);
  let exp_mul = max(u_ae.x, 1e-4) * max(u_sp.dims_exposure.z, 1e-4);
  let mapped = sp_aces_preview(rad * exp_mul);
  let ndotv = saturate(dot(sphere_n, -rd));
  let rim = smoothstep(0.0, 0.14, ndotv);
  let final_col = mix(mapped * 0.25, mapped, rim);
  return FsOut(vec4<f32>(final_col, 1.0), hit_z);
}
