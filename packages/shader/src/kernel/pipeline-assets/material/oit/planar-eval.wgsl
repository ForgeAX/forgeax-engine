    let planar_refl = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_albedo, in.world_pos, n, v, roughness,
    );
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
