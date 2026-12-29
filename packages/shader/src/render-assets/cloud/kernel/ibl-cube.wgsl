struct CloudIblCubeVertex {
  @builtin(position) position: vec4f,
  @location(0) direction: vec3f,
};

@vertex
fn vs_ibl_cube(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) face_index: u32,
) -> CloudIblCubeVertex {
  let x = select(-1.0, 3.0, vertex_index == 1u);
  let y = select(-1.0, 3.0, vertex_index == 2u);
  var dir = vec3f(0.0, 1.0, 0.0);
  switch face_index {
    case 0u: { dir = vec3f(1.0, y, -x); }
    case 1u: { dir = vec3f(-1.0, y, x); }
    case 2u: { dir = vec3f(x, 1.0, -y); }
    case 3u: { dir = vec3f(x, -1.0, y); }
    case 4u: { dir = vec3f(x, y, 1.0); }
    default: { dir = vec3f(-x, y, -1.0); }
  }
  return CloudIblCubeVertex(vec4f(x, y, 0.5, 1.0), dir);
}

@fragment
fn fs_main(input: CloudIblCubeVertex) -> @location(0) vec4f {
  let dir = normalize(input.direction);
  return cloud_trace(cloud.camera.xyz, dir, vec2f(CLOUD_MAX_KM), 0.5).color;
}
