
struct ReflectionProbeEntry {
  // xyz: world box center, w: intensity
  center_intensity: vec4<f32>,
  // xyz: world box halfExtents, w: flags (bit 0: boxProjection)
  extents_flags: vec4<f32>,
  // x: PMREM array layer, y: priority, z: blendBand (default 0.15), w: reserved
  probe_params: vec4<f32>,
};
struct ReflectionProbeTableUniform {
  // x: active probe count (0..16), y..w: reserved
  header: vec4<u32>,
  probes: array<ReflectionProbeEntry, 16>,
};
@group(2) @binding(20) var t_reflection_probes: texture_2d_array<f32>;
@group(2) @binding(21) var<uniform> u_reflection_probes: ReflectionProbeTableUniform;

__FX_TPL_0__
__FX_TPL_1__

fn eval_scene_reflection_probes(
  world_pos: vec3<f32>,
  r_dir: vec3<f32>,
  roughness: f32,
) -> vec4<f32> {
  if (skip_scene_captures()) { return vec4<f32>(0.0); }
  let count = min(u_reflection_probes.header.x, 16u);
  if (count == 0u) {
    return vec4<f32>(0.0);
  }
  var acc_rgb = vec3<f32>(0.0);
  var acc_w = 0.0;
  var tier_rgb = vec3<f32>(0.0);
  var tier_w_sum = 0.0;
  var tier_cov = 0.0;
  var tier_active = false;
  var tier_prio = 0.0;

  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let p = u_reflection_probes.probes[i];
    let center = p.center_intensity.xyz;
    let extents = max(p.extents_flags.xyz, vec3<f32>(0.0001));
    let rel = abs(world_pos - center) / extents;
    let max_rel = max(rel.x, max(rel.y, rel.z));
    if (max_rel >= 1.0) {
      continue;
    }
    let prio = p.probe_params.y;
    if (tier_active && prio < tier_prio - 1e-4) {
      let rem = max(1.0 - acc_w, 0.0);
      let contrib = min(tier_cov, rem);
      acc_rgb = acc_rgb + (tier_rgb / max(tier_w_sum, 1e-6)) * contrib;
      acc_w = acc_w + contrib;
      tier_rgb = vec3<f32>(0.0);
      tier_w_sum = 0.0;
      tier_cov = 0.0;
      tier_active = false;
      if (acc_w >= 0.999) {
        break;
      }
    }
    if (!tier_active) {
      tier_active = true;
      tier_prio = prio;
    }
    let band = clamp(p.probe_params.z, 0.02, 0.5);
    let edge_w = smoothstep(1.0, 1.0 - band, max_rel);
    var sample_dir = r_dir;
    if (p.extents_flags.w > 0.5) {
      sample_dir = box_project(world_pos, r_dir, center, extents);
    }
    let layer = u32(max(p.probe_params.x, 0.0) + 0.5);
    let radiance = samplePmremArrayLayer(t_reflection_probes, s_env_cube, layer, sample_dir, roughness)
      * max(p.center_intensity.w, 0.0);
    let weight = edge_w / (0.05 + dot(rel, rel));
    tier_rgb = tier_rgb + radiance * weight;
    tier_w_sum = tier_w_sum + weight;
    tier_cov = 1.0 - (1.0 - tier_cov) * (1.0 - edge_w);
  }
  if (tier_active && acc_w < 0.999) {
    let rem = max(1.0 - acc_w, 0.0);
    let contrib = min(tier_cov, rem);
    acc_rgb = acc_rgb + (tier_rgb / max(tier_w_sum, 1e-6)) * contrib;
    acc_w = acc_w + contrib;
  }
  if (acc_w <= 1e-6) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(acc_rgb / acc_w, saturate(acc_w));
}
