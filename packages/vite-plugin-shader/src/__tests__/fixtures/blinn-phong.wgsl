#define_import_path custom_fixture::blinn_phong

#import forgeax_view::common::{transformNormal, View, Mesh, view, meshes}

// Clean-room Blinn-Phong test fixture (Blinn 1977 half-vector specular model).
// Exercises custom user WGSL shader compilation against the shared View/Mesh
// bindings without allocating additional @group(1) texture slots above 6.

const TEST_LIGHT_POS   : vec3<f32> = vec3<f32>(0.0, 2.0, 2.0);
const TEST_LIGHT_COLOR : vec3<f32> = vec3<f32>(1.0, 1.0, 1.0);
const TEST_EXPONENT    : f32       = 32.0;

struct VsIn {
  @location(0) pos     : vec3<f32>,
  @location(1) normal  : vec3<f32>,
  @location(2) uv      : vec2<f32>,
  @location(3) tangent : vec4<f32>,
};

struct VsOut {
  @builtin(position) clip        : vec4<f32>,
  @location(0)       worldPos    : vec3<f32>,
  @location(1)       worldNormal : vec3<f32>,
  @location(2)       uv          : vec2<f32>,
};

@vertex
fn vs_main(in : VsIn, @builtin(instance_index) idx : u32) -> VsOut {
  let world = meshes[idx].worldFromLocal * vec4<f32>(in.pos, 1.0);
  var out : VsOut;
  out.clip = view.worldViewProj * world;
  out.worldPos = world.xyz;
  out.worldNormal = normalize(transformNormal(meshes[idx].worldFromLocal, in.normal));
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let n = normalize(in.worldNormal);
  let v = normalize(view.cameraPos - in.worldPos);
  let l = normalize(TEST_LIGHT_POS - in.worldPos);
  let h = normalize(v + l);

  let albedo = textureSample(baseColorTexture, baseColorTexture_sampler, in.uv).rgb;
  let diffuse = max(dot(n, l), 0.0);
  let specular = pow(max(dot(n, h), 0.0), TEST_EXPONENT);
  let radiance = (0.08 + diffuse + specular) * TEST_LIGHT_COLOR * albedo;

  return vec4<f32>(radiance, 1.0);
}
