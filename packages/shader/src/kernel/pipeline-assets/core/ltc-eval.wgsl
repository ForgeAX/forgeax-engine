      let rect_col = lt.color_outer_cos.rgb * lt.direction_intensity.w;
      direct = direct + eval_rect_area_ltc_standard(
        n,
        v,
        in.world_pos,
        base,
        f0,
        spec_f90,
        roughness,
        metallic,
        lt.position_range.xyz,
        lt.direction_intensity.xyz,
        lt.meta_inner_decay.yzw,
        rect_col,
        (lt_rect_two_sided & 1u) != 0u,
      );