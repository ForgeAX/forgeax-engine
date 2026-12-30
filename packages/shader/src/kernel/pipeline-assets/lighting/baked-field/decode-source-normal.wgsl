
@group(0) @binding(7) var<storage, read> gatheredIn: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> upsampled: array<vec4<f32>>;

@compute @workgroup_size(64)
fn upsampleBakedField(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = fieldLinearId(gid, groups);
  let extent = u_baked.gather_dims.zw;
  if (i >= extent.x * extent.y) { return; }
  upsampled[i] = vec4<f32>(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let pixel = vec2<u32>(i % extent.x, i / extent.x);
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
  let surfaceSample = loadBakedSurfaceSample(pixel, depth, extent);
  if (!surfaceSample.valid) { return; }
  let position = surfaceSample.position;
  let normal = surfaceSample.normal;
  let size = u_baked.gather_dims.xy;
  let spacing = irradianceField.originSpacing.w;
  let xy = clamp(vec2<f32>(pixel) * 0.5, vec2<f32>(0.0), vec2<f32>(size - vec2<u32>(1u)));
  let base = vec2<u32>(min(floor(xy), vec2<f32>(max(size, vec2<u32>(2u)) - vec2<u32>(2u))));
  let f = xy - vec2<f32>(base);
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2<u32>(tap & 1u, tap >> 1u);
    let g = min(base + offset, size - vec2<u32>(1u));
    let value = gatheredIn[g.y * size.x + g.x];
    if (value.w == 0.0) { continue; }
    let source = min(g * 2u, extent - vec2<u32>(1u));
    let sourceDepth = textureLoad(gbufferDepth, vec2<i32>(source), 0);
    let sourceSample = loadBakedSurfaceSample(source, sourceDepth, extent);
    if (!sourceSample.valid) { continue; }
    let sourcePosition = sourceSample.position;
    let sourceNormal = sourceSample.normal;
    let axis = select(vec2<f32>(1.0) - f, f, offset > vec2<u32>(0u));
    let plane = abs(dot(sourcePosition - position, normal)) / (0.25 * spacing);
    let weight = axis.x * axis.y * exp(-plane * plane) * pow(max(dot(sourceNormal, normal), 0.0), 8.0);
    if (!(weight > 0.0)) { continue; }
    sum += value.xyz * weight;
    total += weight;
  }
  if (total > 0.0) {
    upsampled[i] = vec4<f32>(sum / total, 1.0);
  } else {
    let toView = u_baked.cam_pos_normal_mode.xyz - position;
    let fallback = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
    upsampled[i] = select(vec4<f32>(0.0), vec4<f32>(fallback.xyz, 1.0), fallback.w > 0.0);
  }
}
