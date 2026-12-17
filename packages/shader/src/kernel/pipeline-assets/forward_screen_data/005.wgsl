
fn standardScreenCoordinate(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  layer : u32,
) -> vec2<u32> {
  let clip = worldViewProjection * vec4<f32>(worldPosition, 1.0);
  let uv = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  let pixel = vec2<u32>(clamp(uv * vec2<f32>(screenSize), vec2<f32>(0.0), vec2<f32>(screenSize - 1u)));
  return pixel + vec2<u32>(layer % 2u, layer / 2u) * screenSize;
}

fn sampleStandardScreenData(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  layer : u32,
  data : texture_2d<f32>,
) -> vec4<f32> {
  return textureLoad(data, vec2<i32>(standardScreenCoordinate(worldPosition, worldViewProjection, screenSize, layer)), 0);
}

fn sampleStandardContactShadow(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  data : texture_2d<f32>,
) -> f32 {
  return sampleStandardScreenData(worldPosition, worldViewProjection, screenSize, 0u, data).g;
}

fn sampleStandardScreenAo(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  data : texture_2d<f32>,
) -> f32 {
  return sampleStandardScreenData(worldPosition, worldViewProjection, screenSize, 0u, data).a;
}

struct StandardDecalSurface {
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  roughness : f32,
};

fn applyStandardScreenDecals(
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  baseRoughness : f32,
  color : vec4<f32>,
  normal : vec4<f32>,
  roughness : vec4<f32>,
) -> StandardDecalSurface {
  var finalNormal = normalWS;
  let normalSum = normal.xyz + normalWS * (1.0 - normal.a);
  if (dot(normalSum, normalSum) > 0.000001) { finalNormal = normalize(normalSum); }
  return StandardDecalSurface(
    color.rgb + baseColor * (1.0 - color.a),
    finalNormal,
    roughness.r + baseRoughness * (1.0 - roughness.a),
  );
}
