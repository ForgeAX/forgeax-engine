fn KERNEL_FOG_FN(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let fog_mode = u32(KERNEL_FOG_VIEW_UNIFORM.fog_params0.w + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  var fog_origin = KERNEL_FOG_VIEW_UNIFORM.camera_pos_exposure.xyz;
#ifdef KERNEL_FOG_MIRROR_ORIGIN
  if ((KERNEL_FOG_VIEW_UNIFORM.view_flags.x & 32u) != 0u) {
    let p_eye = dot(KERNEL_FOG_VIEW_UNIFORM.clip_plane, vec4<f32>(fog_origin, 1.0));
    let p_surf = dot(KERNEL_FOG_VIEW_UNIFORM.clip_plane, vec4<f32>(world_pos, 1.0));
    let t_hit = saturate(p_eye / min(p_eye - p_surf, -1e-20));
    fog_origin = mix(fog_origin, world_pos, t_hit);
  }
#endif
  let delta = world_pos - fog_origin;
#ifdef KERNEL_FOG_HAS_VIEW_MAT
  let radial_dist = length(delta);
  let ortho_dist = abs((KERNEL_FOG_VIEW_UNIFORM.view_mat * vec4<f32>(world_pos, 1.0)).z);
  let dist = select(radial_dist, ortho_dist, KERNEL_FOG_VIEW_UNIFORM.clip_meta.w > 0.5);
#else
  let dist = length(delta);
#endif
  let density = KERNEL_FOG_VIEW_UNIFORM.fog_params1.x;
  let falloff = KERNEL_FOG_VIEW_UNIFORM.fog_params1.y;
  let f_near = KERNEL_FOG_VIEW_UNIFORM.fog_params1.z;
  let f_far = KERNEL_FOG_VIEW_UNIFORM.fog_params1.w;
  let max_op = KERNEL_FOG_VIEW_UNIFORM.fog_params2.x;
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    if (f_far > 0.0 && dist > f_far) { return hdr_in; }
    var seg_origin = fog_origin;
    var seg_delta = delta;
    var seg_dist = dist;
    if (f_near > 0.0) {
      if (dist <= f_near) { return hdr_in; }
      let t = f_near / dist;
      seg_origin = fog_origin + delta * t;
      seg_delta = delta - delta * t;
      seg_dist = (1.0 - t) * dist;
    }
    let rho = height_fog_density(density, -falloff * seg_origin.y);
    fog_f = 1.0 - exp(-height_segment_depth(rho, seg_dist, falloff * seg_delta.y));
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = saturate((dist - f_near) / (f_far - f_near));
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = select(saturate(fog_f) * max_op,min(fog_f,max_op),fog_mode == 1u);
  // ExponentialHeightFog & Three.js fog_fragment: additive-blended surfaces fade toward
  // black (hdr_in * (1 - fog_f)) instead of adding fog in-scatter luminance.
  let fog_hdr = select(
    KERNEL_FOG_VIEW_UNIFORM.fog_params0.rgb * KERNEL_FOG_VIEW_UNIFORM.camera_pos_exposure.w,
    vec3<f32>(0.0),
    is_additive,
  );
  return mix(hdr_in, fog_hdr, fog_f);
}