  let ior = u_mat.physical0.w;
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = u_mat.physical3.rgb;
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let dielectric_f90 = saturate(specular_intensity);
  let _ir_packed = u32(max(u_mat.transmission1.w, 0.0) + 0.5);
  let _ir_ior = select(1.3, 1.0 + f32(_ir_packed & 255u) * (2.0 / 255.0), _ir_packed != 0u);
  let _ir_max = select(400.0, f32((_ir_packed >> 8u) & 255u) * 8.0, _ir_packed != 0u);
  let f0_irid_d = select(f0_dielectric, evaluateIridescenceIblF0(f0_dielectric, dielectric_f90, saturate(u_mat.physical3.w), _ir_ior, _ir_max, ndotv), u_mat.physical3.w > 0.0);
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_irid_d, base, metallic);
  let clearcoat = saturate(u_mat.physical0.x);
  let cc_rough = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y, 0.045), normal_spread), 0.045, 1.0);
  let sheen = u_mat.normal_extra.w;
  let sheen_rough = clamp(u_mat.physical0.z, 0.07, 1.0);
  let sheen_color = u_mat.physical1.rgb;
  let transmission = saturate(u_mat.physical1.w);
  let aniso_signed = clamp(u_mat.physical2.x, -1.0, 1.0);
  let anisotropy = abs(aniso_signed);
  let aniso_rot = u_mat.physical2.y;
  var aniso_t = vec3<f32>(1.0, 0.0, 0.0);
  var aniso_b = vec3<f32>(0.0, 1.0, 0.0);
  var aniso_geom_b = vec3<f32>(0.0, 1.0, 0.0);
  if (anisotropy > 0.001) {
    // UE 5.8.1 ShadingCommon.ush / BRDF.ush:
    // 1. Construct a strict unit-orthonormal geometric basis (geom_t, geom_b, geom_n) for IBL
    //    bent-normal fiber direction (aniso_geom_b), unaffected by high-frequency normal-map ripples.
    //    Without explicit vertex tangents, derive from uv_b first (latitude/meridian bitangent) so
    //    trapezoidal UV-sphere quads avoid diagonal du/dy sawtooth faceting.
    // 2. Orthonormalize against shading normal n via Gram-Schmidt for direct BRDF
    //    (aniso_t, aniso_b, n) so D_GGXaniso / Vis_SmithJointAniso satisfy
    //    (T.H)^2 + (B.H)^2 + (N.H)^2 == 1 with zero plateau clamp and zero grazing fireflies.
    let has_wt = abs(in.world_t.w) > 1e-4 && dot(in.world_t.xyz, in.world_t.xyz) > 1e-6;
    var geom_t = vec3<f32>(1.0, 0.0, 0.0);
    var geom_b = vec3<f32>(0.0, 1.0, 0.0);
    var t_hand = 1.0;
    if (has_wt) {
      t_hand = select(-1.0, 1.0, in.world_t.w >= 0.0);
      let g_proj_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
      if (g_proj_t_len2 > 1e-8) {
        geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
        let g_raw_b = cross(geom_n, geom_t) * t_hand;
        let g_raw_b_len2 = dot(g_raw_b, g_raw_b);
        geom_b = select(vec3<f32>(0.0, 1.0, 0.0), g_raw_b * inverseSqrt(g_raw_b_len2), g_raw_b_len2 > 1e-12);
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    } else {
      let q1perp = cross(geom_n, dpos_dy);
      let q0perp = cross(dpos_dx, geom_n);
      let uv_t = q1perp * duv_dx.x + q0perp * duv_dy.x;
      let uv_b = q1perp * duv_dx.y + q0perp * duv_dy.y;
      let uv_b_len2 = dot(uv_b, uv_b);
      let uv_t_len2 = dot(uv_t, uv_t);
      if (uv_b_len2 > 1e-30) {
        let raw_b = uv_b * inverseSqrt(uv_b_len2);
        let g_proj_b = raw_b - geom_n * dot(raw_b, geom_n);
        let g_proj_b_len2 = dot(g_proj_b, g_proj_b);
        if (g_proj_b_len2 > 1e-8) {
          geom_b = g_proj_b * inverseSqrt(g_proj_b_len2);
          t_hand = select(-1.0, 1.0, dot(cross(geom_b, geom_n), uv_t) >= 0.0);
          let g_raw_t = cross(geom_b, geom_n) * t_hand;
          let g_raw_t_len2 = dot(g_raw_t, g_raw_t);
          geom_t = select(vec3<f32>(1.0, 0.0, 0.0), g_raw_t * inverseSqrt(g_raw_t_len2), g_raw_t_len2 > 1e-12);
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else if (uv_t_len2 > 1e-30) {
        let raw_t = uv_t * inverseSqrt(uv_t_len2);
        let g_proj_t = raw_t - geom_n * dot(raw_t, geom_n);
        let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
        if (g_proj_t_len2 > 1e-8) {
          geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
          geom_b = normalize(cross(geom_n, geom_t));
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    }
    var base_t = geom_t;
    var base_b = geom_b;
    let proj_b = geom_b - n * dot(geom_b, n);
    let proj_b_len2 = dot(proj_b, proj_b);
    if (proj_b_len2 > 1e-8) {
      base_b = proj_b * inverseSqrt(proj_b_len2);
      let raw_t = cross(base_b, n) * t_hand;
      let raw_t_len2 = dot(raw_t, raw_t);
      base_t = select(geom_t, raw_t * inverseSqrt(raw_t_len2), raw_t_len2 > 1e-12);
    } else {
      let fallback_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
      let fb_t = cross(fallback_up, n);
      let fb_t_len2 = dot(fb_t, fb_t);
      base_t = select(vec3<f32>(1.0, 0.0, 0.0), fb_t * inverseSqrt(fb_t_len2), fb_t_len2 > 1e-12);
      let fb_b = cross(n, base_t);
      let fb_b_len2 = dot(fb_b, fb_b);
      base_b = select(vec3<f32>(0.0, 1.0, 0.0), fb_b * inverseSqrt(fb_b_len2), fb_b_len2 > 1e-12);
    }
    let aniso_rot_p = aniso_rot - floor(aniso_rot * (1.0 / 3.14159265) + 0.25) * 3.14159265;
    let ca = cos(aniso_rot_p);
    let sa = sin(aniso_rot_p);
    let _rot_t = base_t * ca + base_b * sa;
    let _rot_b = base_b * ca - base_t * sa;
    let _g_rot_t = geom_t * ca + geom_b * sa;
    let _g_rot_b = geom_b * ca - geom_t * sa;
    aniso_t = select(_rot_b, _rot_t, aniso_signed >= 0.0);
    aniso_b = select(-_rot_t, _rot_b, aniso_signed >= 0.0);
    aniso_geom_b = select(-_g_rot_t, _g_rot_b, aniso_signed >= 0.0);
  }