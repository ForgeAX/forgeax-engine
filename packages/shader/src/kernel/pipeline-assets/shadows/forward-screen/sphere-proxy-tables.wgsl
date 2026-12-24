const PHI: f32 = 1.618034;
const SPHERE_PROXY = array<vec3<f32>, 12>(
  vec3<f32>(-1.0, PHI, 0.0), vec3<f32>(1.0, PHI, 0.0), vec3<f32>(-1.0, -PHI, 0.0), vec3<f32>(1.0, -PHI, 0.0),
  vec3<f32>(0.0, -1.0, PHI), vec3<f32>(0.0, 1.0, PHI), vec3<f32>(0.0, -1.0, -PHI), vec3<f32>(0.0, 1.0, -PHI),
  vec3<f32>(PHI, 0.0, -1.0), vec3<f32>(PHI, 0.0, 1.0), vec3<f32>(-PHI, 0.0, -1.0), vec3<f32>(-PHI, 0.0, 1.0),
);
const SPHERE_PROXY_TRIANGLES = array<u32, 60>(
  0u,11u,5u, 0u,5u,1u, 0u,1u,7u, 0u,7u,10u, 0u,10u,11u, 1u,5u,9u, 5u,11u,4u, 11u,10u,2u, 10u,7u,6u, 7u,1u,8u,
  3u,9u,4u, 3u,4u,2u, 3u,2u,6u, 3u,6u,8u, 3u,8u,9u, 4u,9u,5u, 2u,4u,11u, 6u,2u,10u, 8u,6u,7u, 9u,8u,1u,
);