
// Pass 1B: Half-Res UE 5.8.1 Bent-Normal Short-Range GTAO (12-tap analytic cosine-arc integral).
// 2 orthogonal slices x 2 sides x 3 steps sampling multi-mip Furthest-HZB (.r) + full-res step 1.
// Output RGBA16F: .xy = oct_encode(bent_normal), .z = short_ao (no artificial 0.50 floor), .w = cam_dist.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_hzb: texture_2d<f32>;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var out_short_ao_raw: texture_storage_2d<rgba16float, write>;

fn gtao_integrate_arc(h1: f32, h2: f32, n_ang: f32) -> f32 {
  let cos_n = cos(n_ang);
  let sin_n = sin(n_ang);
  let a = 0.25 * (-cos(2.0 * h1 - n_ang) + cos_n + 2.0 * h1 * sin_n);
  let b = 0.25 * (-cos(2.0 * h2 - n_ang) + cos_n + 2.0 * h2 * sin_n);
  return max(a + b, 0.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_short_ao_raw));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(px * 2, vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let ao_strength = clamp(u_lumen.rc_prev_origin1.w, 0.0, 1.5);
  if (depth <= 0.0 || mode_code == 0u) {
    textureStore(out_short_ao_raw, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_short_ao_raw, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
  let to_cam = u_lumen.cam_pos_maxdist.xyz - wp;
  let cam_dist = max(length(to_cam), 0.15);
  let view_dir = to_cam / cam_dist;

  if (ao_strength <= 0.001) {
    textureStore(out_short_ao_raw, px, vec4<f32>(oct_encode(wn), 1.0, cam_dist));
    return;
  }

  let cam_right = normalize(u_lumen.inv_view[0].xyz);
  let cam_up = normalize(u_lumen.inv_view[1].xyz);
  let radius_m = max(u_lumen.probe_grid.w, 0.30);
  let uv_radius = clamp(radius_m / (cam_dist * 1.45), 0.008, 0.075);
  let aspect = f32(d_dims.y) / max(f32(d_dims.x), 1.0);
  let frame_u = u32(u_lumen.screen_frame.z);
  let bn = lumen_upsample_blue_noise(px, frame_u);
  let base_ang = bn.x * PI;
  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 3);
  let falloff_start = radius_m * 0.45;
  let inv_falloff_range = 1.0 / max(radius_m * 1.15, 0.05);

  var vis_sum = 0.0;
  var bent_sum = vec3<f32>(0.0);

  for (var slice = 0; slice < 2; slice = slice + 1) {
    let phi = base_ang + f32(slice) * (PI * 0.5);
    let c_phi = cos(phi);
    let s_phi = sin(phi);
    // Screen UV has +y downward while camera world up is +y upward.
    let dir_uv = vec2<f32>(c_phi * aspect, -s_phi);
    let slice_w_raw = cam_right * c_phi + cam_up * s_phi;
    let slice_ortho = slice_w_raw - view_dir * dot(slice_w_raw, view_dir);
    let slice_t = select(cam_right, normalize(slice_ortho), dot(slice_ortho, slice_ortho) > 1e-6);
    let slice_axis = cross(view_dir, slice_t);

    let proj_n = wn - slice_axis * dot(wn, slice_axis);
    let proj_n_len = max(length(proj_n), 1e-4);
    let proj_n_unit = proj_n / proj_n_len;
    let cos_n = clamp(dot(proj_n_unit, view_dir), -1.0, 1.0);
    let sign_n = select(-1.0, 1.0, dot(proj_n_unit, slice_t) >= 0.0);
    let n_ang = sign_n * acos(cos_n);

    var cos_h1 = -1.0; // +slice_t horizon
    var cos_h2 = -1.0; // -slice_t horizon

    for (var s = 1; s <= 3; s = s + 1) {
      let step_f = (f32(s) - 0.5 + (bn.y - 0.5) * 0.5) / 3.0;
      let step_uv = dir_uv * (uv_radius * step_f * step_f);
      let step_px = length(step_uv * vec2<f32>(out_dims));
      let mip = clamp(i32(floor(log2(max(step_px, 1.0)) - 0.5)), 0, max_mip);

      for (var side = 0; side < 2; side = side + 1) {
        let sgn = select(-1.0, 1.0, side == 0);
        let suv = uv + step_uv * sgn;
        if (suv.x < 0.002 || suv.x > 0.998 || suv.y < 0.002 || suv.y > 0.998) {
          continue;
        }
        var sd = 0.0;
        if (s == 1) {
          let sdp = clamp(vec2<i32>(suv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
          sd = textureLoad(t_depth, sdp, 0);
        } else {
          sd = lumen_hzb_load_mip(t_hzb, suv, mip).x;
        }
        if (sd <= 0.0) {
          continue;
        }
        let swp = lumen_reconstruct_world(suv, sd, u_lumen.inv_view_proj);
        let delta = swp - wp;
        let dist = length(delta);
        if (dist > 0.015 && dist < radius_m * 1.65) {
          let h_cos = dot(delta / dist, view_dir);
          let falloff = clamp((dist - falloff_start) * inv_falloff_range, 0.0, 1.0);
          let adj_cos = mix(h_cos, -1.0, falloff * falloff);
          if (side == 0) {
            cos_h1 = max(cos_h1, adj_cos);
          } else {
            cos_h2 = max(cos_h2, adj_cos);
          }
        }
      }
    }

    var h1 = acos(clamp(cos_h1, -1.0, 1.0));
    var h2 = -acos(clamp(cos_h2, -1.0, 1.0));
    h1 = n_ang + min(h1 - n_ang, PI * 0.5);
    h2 = n_ang + max(h2 - n_ang, -PI * 0.5);

    let vis_slice = proj_n_len * gtao_integrate_arc(h1, h2, n_ang);
    vis_sum += vis_slice;

    let bent_ang = (h1 + h2) * 0.5;
    let bent_in_plane = view_dir * cos(bent_ang) + slice_t * sin(bent_ang);
    bent_sum += (bent_in_plane * proj_n_len + slice_axis * dot(wn, slice_axis)) * max(vis_slice, 0.05);
  }

  let raw_ao = clamp(vis_sum * 0.5, 0.0, 1.0);
  let final_ao = clamp(mix(1.0, raw_ao, clamp(ao_strength, 0.0, 1.0)), 0.05, 1.0);
  let bent_len = length(bent_sum);
  var bent_n = select(wn, bent_sum / bent_len, bent_len > 1e-4);
  bent_n = normalize(mix(bent_n, wn, smoothstep(0.85, 1.0, final_ao)));
  textureStore(out_short_ao_raw, px, vec4<f32>(oct_encode(bent_n), final_ao, cam_dist));
}
