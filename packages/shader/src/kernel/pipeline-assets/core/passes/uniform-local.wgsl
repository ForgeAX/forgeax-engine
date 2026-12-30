  var fb_cl_range: vec2<u32>;
  if (fb_cl_active) {
    fb_cl_range = fb_cluster_cell_range(in.world_pos);
  } else {
    let light_count = min(u32(max(u_scene.ground_color_light_count.w, 0.0) + 0.5), 32u);
    fb_cl_range = vec2<u32>(0u, light_count - fb_dir_count);
  }
  for (var li = 0u; li < fb_cl_range.y; li++) {
    var lt: FallbackLight;
    var lt_channels: u32;
    var lt_spot_slot_plus_one: u32;
    var lt_rect_two_sided: u32;
    if (fb_cl_active) {
      let cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.y + fb_cl_range.x + li);
      let cl_meta = fb_load_cluster_light_meta(cl_idx);
      lt_channels = cl_meta.x;
      lt_spot_slot_plus_one = cl_meta.y;
      lt_rect_two_sided = cl_meta.z;
      if ((lt_channels & u_draw.light_meta.x) == 0u) {
        continue;
      }
      lt = fb_load_cluster_light(cl_idx);
    } else {
      let row = fb_dir_count + li;
      let row_meta = u_scene.light_channels[row];
      lt_channels = row_meta.x;
      lt_spot_slot_plus_one = row_meta.y;
      lt_rect_two_sided = row_meta.z;
      if ((lt_channels & u_draw.light_meta.x) == 0u) {
        continue;
      }
      lt = u_scene.lights[row];
    }
    let kind = u32(max(lt.meta_inner_decay.x, 0.0) + 0.5);
    if (kind == 3u) {
KERNEL_UNIFORM_LTC_STMT
      continue;
    }
    let to_l = lt.position_range.xyz - in.world_pos;
    let raw_dist_sq = dot(to_l, to_l);
    let dist_sq = max(raw_dist_sq, 1e-4);
    let dist = sqrt(dist_sq);
    let l_dir = to_l / dist;
    let decay = lt.meta_inner_decay.z;
    let rng = lt.position_range.w;
    let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
    var atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
    if (kind == 2u) {
      let sd_len = length(lt.direction_intensity.xyz);
      let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), lt.direction_intensity.xyz / sd_len, sd_len > 1e-5);
      let cos_a = dot(-l_dir, spot_dir);
      let outer_c = lt.color_outer_cos.w;
      let inner_c = max(lt.meta_inner_decay.y, outer_c + 0.001);
      atten = atten * smoothstep(outer_c, inner_c, cos_a);
      let spot_slot_plus_one = lt_spot_slot_plus_one;
      if (spot_slot_plus_one > 0u && recv_shadow) {
        let sp_vis = fb_sample_spot_shadow(spot_slot_plus_one - 1u, in.world_pos, geom_n);
        atten = atten * mix(1.0, sp_vis, saturate(lt.meta_inner_decay.w));
      }
    }
    let radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten;
    direct = direct + KERNEL_UNIFORM_BRDF_EXPR * radiance;
  }