#define_import_path forgeax_vfx::strip_geometry

fn stripCorner(vertexIndex: u32) -> vec2<f32> {
  let corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
  );
  return corners[vertexIndex];
}

fn segmentPosition(start: vec3<f32>, endpoint: vec3<f32>, corner: vec2<f32>, width: f32) -> vec3<f32> {
  let delta = endpoint.xy - start.xy;
  let normal = normalize(vec2<f32>(-delta.y, delta.x) + vec2<f32>(0.000001, 0.0));
  let point = mix(start, endpoint, corner.x);
  return vec3<f32>(point.xy + normal * corner.y * width, point.z);
}

fn trailPosition(start: vec3<f32>, endpoint: vec3<f32>, corner: vec2<f32>, width: f32, age: f32) -> vec3<f32> {
  let delta = endpoint.xy - start.xy;
  let normal = normalize(vec2<f32>(-delta.y, delta.x) + vec2<f32>(0.000001, 0.0));
  let tangent = normalize(delta + vec2<f32>(0.000001, 0.0));
  let taper = max(0.0, 1.0 - age);
  let point = mix(start, endpoint, corner.x) + vec3<f32>(
    tangent * ((corner.x * 2.0 - 1.0) * width),
    0.0,
  );
  return vec3<f32>(
    point.xy + normal * corner.y * width * taper,
    point.z,
  );
}
