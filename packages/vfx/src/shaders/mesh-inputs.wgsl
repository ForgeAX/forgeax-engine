#define_import_path forgeax::vfx-render.particles.mesh-inputs
#pragma variant_axis ATMOSPHERE_AVAILABLE
#import forgeax_vfx::mesh_vertex::{ParticleMeshOutput, meshVertex, meshSurface}
#import forgeax_view::common::{view, viewPreExposure}
#import forgeax_material::standard_surface::{StandardSurfaceFactors, evaluateStandardSurface, material}
#import forgeax_material::standard_surface::{materialTextureFilteringWitness}

#pragma variant_axis STORAGE_BUFFER_AVAILABLE
#pragma variant_axis CLUSTER_FORWARD_AVAILABLE
#pragma variant_axis EXTENDED_LIGHTING_AVAILABLE
#pragma variant_axis PROJECTOR_AVAILABLE
#pragma variant_axis LEAN_LIGHTING

// Retain the full declared material ABI in reflection, including inactive inputs.
fn materialInterfaceWitness() { materialTextureFilteringWitness(); }

struct VertexInput {
  @location(0) geometry_position: vec3<f32>,
  @location(1) geometry_normal: vec3<f32>,
  @location(2) geometry_uv: vec2<f32>,
  @location(3) geometry_tangent: vec4<f32>,
  @location(14) geometry_color: vec4<f32>,
  @location(15) geometry_uv1: vec2<f32>,
  @location(4) center: vec3<f32>,
  @location(5) right: vec3<f32>,
  @location(6) up: vec3<f32>,
  @location(7) forward: vec3<f32>,
  @location(8) particle_color: vec4<f32>,
  @location(9) render_controls: vec2<f32>,
  @location(10) particle_inputs: vec4<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> ParticleMeshOutput {
  let color = input.geometry_color * input.particle_color * (0.35 + 0.65 * saturate(input.particle_inputs.x));
  return meshVertex(input.geometry_position, input.geometry_normal, input.geometry_uv,
    input.geometry_tangent, color, input.geometry_uv1, input.center,
    input.right, input.up, input.forward, input.render_controls);
}

@fragment
fn fs_main(input: ParticleMeshOutput) -> @location(0) vec4<f32> {
  let surface = meshSurface(input);
  let out = evaluateStandardSurface(surface, StandardSurfaceFactors(
    input.color * material.baseColor, material.metallic, material.roughness,
    material.emissive, material.emissiveIntensity,
    material.clearcoat, material.clearcoatRoughness,
    input.render_controls.x != 0.0, input.render_controls.y != 0.0,
  )).color;
  return vec4<f32>(out.rgb * viewPreExposure(view), out.a);
}
