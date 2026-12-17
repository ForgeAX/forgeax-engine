#define_import_path forgeax_material::light_function_v1

// Engine-owned input ABI for authored Light Function materials.
// Deliberately excludes sceneDepth, GBuffer, and worldPosition so authored
// light functions remain view-independent and bakeable into the 2D Atlas.
struct LightFunctionInput {
  // Half-texel aligned local slot UV in [0, 1].
  uv          : vec2<f32>,
  // Unit 3D direction reconstructed from Y-up equirectangular spherical UV
  // (for Point light Cubemap and 3D volume noise sampling).
  lightVector : vec3<f32>,
  // Renderer accumulated elapsed seconds.
  frameTime   : f32,
  // Inverse slot resolution (1.0 / slotRes).
  texelSize   : vec2<f32>,
};
