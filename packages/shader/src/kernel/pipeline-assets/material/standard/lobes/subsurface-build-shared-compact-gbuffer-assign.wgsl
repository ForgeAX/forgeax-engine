select(
    0u,
    (u32(round(clamp(sss_scatter_weight, 0.0, 1.0) * 255.0)) << 24u) |
      max((u32(max(u_mat.uv_xform1.w, 0.0) + 0.5) >> 8u) & 255u, 1u),
    sss_scatter_weight > 0.1,
  )