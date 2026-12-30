
@group(0) @binding(7) var<storage, read_write> gathered: array<vec4<f32>>;

@compute @workgroup_size(64)
fn gatherBakedField(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = fieldLinearId(gid, groups);
  let size = u_baked.gather_dims.xy;
  if (i >= size.x * size.y) { return; }
  let extent = u_baked.gather_dims.zw;
  let scale = select(1u, 2u, any(size != extent));
  let pixel = min(vec2<u32>(i % size.x, i / size.x) * scale, extent - vec2<u32>(1u));
  gathered[i] = vec4<f32>(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
  let surfaceSample = loadBakedSurfaceSample(pixel, depth, extent);
  if (!surfaceSample.valid) { return; }
  let position = surfaceSample.position;
  let normal = surfaceSample.normal;
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let value = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
  gathered[i] = select(vec4<f32>(0.0), vec4<f32>(value.xyz, 1.0), value.w > 0.0);
}
