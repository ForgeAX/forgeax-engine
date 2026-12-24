
struct SingleLayerMediumSurfaceInput {
  positionOS: vec3<f32>,
  positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirectionWS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  vertexColor: vec4<f32>,
  frontFacing: bool,
  frameTime: f32,
  instanceIndex: u32,
  eventRangeStart: u32,
  eventRangeCount: u32,
};

struct SingleLayerMediumSurfaceData {
  normalWS: vec3<f32>,
  roughness: f32,
  coverage: f32,
  foam: f32,
  absorption: vec3<f32>,
  scattering: vec3<f32>,
  ior: f32,
  phaseG: f32,
  maxDistanceMeters: f32,
};
