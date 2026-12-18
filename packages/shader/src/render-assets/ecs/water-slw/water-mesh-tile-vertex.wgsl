struct WaterInfoDescriptor { sliceAndSize: vec4<u32>, heightRange: vec4<f32>, centerAndExtent: vec4<f32> };
struct WaterMaterialDrawData { bodyIndex: u32, viewOriginX: f32, viewOriginY: f32, viewOriginZ: f32 };
struct WaterWaveResult { displacement: vec3<f32>, normal: vec3<f32>, velocity: vec3<f32>, compression: f32 };
struct WaterWaveShading { wave: WaterWaveResult, slopeVariance: f32 };
struct WaterMeshTileVertex {
  position: vec3<f32>, waveRelativeXZ: vec2<f32>, coverageXZ: vec2<f32>, gridXZ: vec2<f32>,
  bodyIndex: u32, waveBodyIndex: u32, far: bool,
};
fn waterMeshTileVertex(localPosition: vec3<f32>, _inst: u32) -> WaterMeshTileVertex {
  return WaterMeshTileVertex(localPosition, localPosition.xz, localPosition.xz, vec2<f32>(0.0), 0u, 0u, false);
}
fn waterDynamicBoundsContains(_b: u32, _p: vec3<f32>) -> bool { return true; }
fn waterMeshCoverageContains(_i: u32, _p: vec2<f32>) -> bool { return true; }
// UE 5.8 SingleLayerWaterComposite.usf:103-104: keep authored low roughness for crisp liquid reflections;
// bound distant sub-pixel wave slope broadening softly instead of fourth-root inflation into frosted glass.
fn waterRoughnessWithSlopeVariance(roughness: f32, slopeVariance: f32) -> f32 {
  return clamp(sqrt(roughness * roughness + min(max(slopeVariance, 0.0) * 0.06, 0.025)), roughness, 0.18);
}
fn waterInfoHeightDepth(worldXZ: vec2<f32>) -> vec3<f32> {
  if (waterInfoDescriptor.centerAndExtent.z <= 0.0) { return vec3<f32>(0.0); }
  let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
  let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let info = textureLoad(waterInfoTexture, p, 0);
  let groundY = mix(waterInfoDescriptor.heightRange.z, waterInfoDescriptor.heightRange.y, clamp(info.w, 0.0, 1.0));
  let waterY = mix(waterInfoDescriptor.heightRange.x, waterInfoDescriptor.heightRange.y, clamp(info.z, 0.0, 1.0));
  return vec3<f32>(waterY, max(waterY - groundY, 0.0), select(0.0, 1.0, info.z > 0.0 || info.w > 0.0));
}
fn waterBodyHeightDepth(_b: u32, worldXZ: vec2<f32>, _fb: vec3<f32>) -> vec3<f32> {
  let info = waterInfoHeightDepth(worldXZ);
  if (info.z > 0.5) { return info; }
  return vec3<f32>(u_mat.extra[0].w, u_mat.extra[7].w, 1.0);
}
fn waterBodyVelocity(_b: u32, worldXZ: vec2<f32>, fallback: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z <= 0.0) { return fallback; }
  let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
  let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(waterInfoTexture, p, 0).xy * 20.48 - vec2<f32>(10.24);
}
