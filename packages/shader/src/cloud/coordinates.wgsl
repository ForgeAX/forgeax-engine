struct CloudRay {
  origin: vec3f,
  direction: vec3f,
};

fn cloud_ndc(uv: vec2f) -> vec2f {
  return uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
}

fn cloud_unproject(matrix: mat4x4f, uv: vec2f, device_z: f32) -> vec3f {
  let h = matrix * vec4f(cloud_ndc(uv), max(1.0e-12, device_z), 1.0);
  return h.xyz / h.w;
}

fn cloud_ray(matrix: mat4x4f, uv: vec2f) -> CloudRay {
  let offset = cloud_unproject(matrix, uv, 0.5);
  if cloud.view.z > 0.0 {
    let near = cloud_unproject(matrix, uv, 1.0);
    let dir = normalize(offset - near);
    return CloudRay(cloud.camera.xyz + near - dir * cloud.exposure.w, dir);
  }
  return CloudRay(cloud.camera.xyz, normalize(offset));
}

fn cloud_distance_km(matrix: mat4x4f, uv: vec2f, z: f32) -> f32 {
  if z <= 0.0 { return CLOUD_MAX_KM; }
  var p = cloud_unproject(matrix, uv, z);
  if cloud.view.z > 0.0 {
    p -= cloud_ray(matrix, uv).origin - cloud.camera.xyz;
  }
  return min(length(p * 0.001), CLOUD_MAX_KM);
}

fn cloud_safe_uv(uv: vec2f, size: vec2f) -> vec2f {
  let inset = min(vec2f(0.5), vec2f(0.51) / size);
  return clamp(uv, inset, vec2f(1.0) - inset);
}

// BlueNoiseCommon.ush: each square frame is stacked vertically.
fn cloud_scalar_noise(noise:texture_2d<f32>, pixel:vec2u, index:u32) -> f32 {
  let size = textureDimensions(noise);
  let side = size.x;
  let wrapped = pixel & vec2u(side - 1u);
  let frame = index & (size.y / side - 1u);
  return textureLoad(noise, wrapped + vec2u(0u, frame * side), 0).x;
}
