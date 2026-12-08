#define_import_path forgeax_vfx::mesh_vertex
#import forgeax_view::common::{view}
#import forgeax_scene_temporal::{sceneViewZ}
#import forgeax_view::fog::{vertex_height_fog}
#import forgeax_material::standard_surface::{VsOut}

struct ParticleMeshOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) normal: vec4<f32>,
  @location(2) @interpolate(flat) render_controls: vec2<f32>,
  @location(4) world_position: vec3<f32>,
  @location(5) uv: vec2<f32>,
  @location(6) tangent: vec4<f32>,
  @location(7) uv_one: vec2<f32>,
};

fn safeNormalize(value: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
  let magnitude = length(value);
  if (magnitude > 0.000001) { return value / magnitude; }
  return fallback;
}

fn meshVertex(
  position: vec3<f32>, normal: vec3<f32>, uv: vec2<f32>, tangentInput: vec4<f32>,
  color: vec4<f32>, uvOne: vec2<f32>, center: vec3<f32>, right: vec3<f32>,
  up: vec3<f32>, forward: vec3<f32>, renderControls: vec2<f32>,
) -> ParticleMeshOutput {
  var output: ParticleMeshOutput;
  output.world_position = center + right * position.x +
    up * position.y + forward * position.z;
  output.position = view.worldViewProj * vec4<f32>(output.world_position, 1.0);
  output.color = color;
  let normalBasisX = cross(up, forward);
  let normalBasisY = cross(forward, right);
  let normalBasisZ = cross(right, up);
  // Cofactors require determinant sign for reflected/non-uniform Scale3.
  let handedness = select(-1.0, 1.0, dot(right, normalBasisX) >= 0.0);
  output.normal = vec4<f32>(safeNormalize(handedness * (
    normalBasisX * normal.x + normalBasisY * normal.y +
    normalBasisZ * normal.z), vec3<f32>(0.0, 1.0, 0.0)), vertex_height_fog(view, output.world_position));
  let tangent = right * tangentInput.x + up * tangentInput.y +
    forward * tangentInput.z;
  output.tangent = vec4<f32>(safeNormalize(tangent - output.normal.xyz * dot(output.normal.xyz, tangent),
    vec3<f32>(1.0, 0.0, 0.0)), tangentInput.w * handedness);
  output.uv = uv;
  output.uv_one = uvOne;
  output.render_controls = renderControls;
  return output;
}

fn meshSurface(input: ParticleMeshOutput) -> VsOut {
  var surface: VsOut;
  let clip = view.worldViewProj * vec4<f32>(input.world_position, 1.0);
  surface.clip = clip;
  surface.worldPos = input.world_position;
  surface.worldNormal = input.normal;
  surface.worldTangent = input.tangent;
  surface.uv = input.uv;
  surface.uvOne = input.uv_one;
  surface.uvTwo = input.uv;
  surface.uvThree = input.uv;
  surface.uvFour = input.uv;
  surface.uvFive = input.uv;
  surface.uvSix = input.uv;
  surface.uvSeven = input.uv;
  surface.ndc = vec4<f32>(clip.xyz / clip.w, 0.0);
  surface.viewZ = sceneViewZ(clip, view.temporalProjection);
  return surface;
}
