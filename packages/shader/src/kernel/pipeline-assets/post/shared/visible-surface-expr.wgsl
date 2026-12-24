vec4<u32>(
      in.vs_meta.x,
      __FX_TPL_0__,
      encodeStandardNormalRoughness(tri_geom_n, 0.0),
      select(0u, select(1u, 3u, is_front), vs_valid),
    )