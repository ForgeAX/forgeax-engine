struct BakedSurfaceSample {
  position: vec3<f32>,
  normal: vec3<f32>,
  valid: bool,
};

#ifdef BAKED_FIELD_GBUFFER_FLOAT
@group(0) @binding(6) var gbufferNormal: texture_2d<f32>;
#else
@group(0) @binding(6) var gbufferNormalPacked: texture_2d<u32>;
#endif

fn loadBakedSurfaceSample(pixel: vec2<u32>, depth: f32, extent: vec2<u32>) -> BakedSurfaceSample {
#ifdef BAKED_FIELD_GBUFFER_PACKED_COMPACT
  let gbA = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).r;
  if (!(depth > 0.0 && depth <= 1.0) || gbA == 0u) {
    return BakedSurfaceSample(vec3<f32>(0.0), vec3<f32>(0.0), false);
  }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let normal = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  return BakedSurfaceSample(position, normal, true);
#elif BAKED_FIELD_GBUFFER_PACKED_FULL
  let packedN = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).rg;
  if (!(depth > 0.0 && depth <= 1.0) || !standardGBufferValid(packedN)) {
    return BakedSurfaceSample(vec3<f32>(0.0), vec3<f32>(0.0), false);
  }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let normal = decodeStandardGBufferNormal(packedN).xyz;
  return BakedSurfaceSample(position, normal, true);
#else
  let rawN = textureLoad(gbufferNormal, vec2<i32>(pixel), 0);
  if (!(depth > 0.0 && depth <= 1.0) || rawN.w < 0.5) {
    return BakedSurfaceSample(vec3<f32>(0.0), vec3<f32>(0.0), false);
  }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let normalMode = u32(max(u_baked.cam_pos_normal_mode.w, 0.0) + 0.5);
  let normal = decodeKernelGBufferNormal(rawN.xyz, normalMode, u_baked.inv_view);
  return BakedSurfaceSample(position, normal, true);
#endif
}