#define_import_path bevy::parallax_mapping

#import forgeax_view::common::{transformNormal, View, Mesh, view, meshes}
#import forgeax_pbr::tbn::{decodeTangentSpaceNormalRg}

// parallax.wgsl — Custom material test fixture for heightfield parallax mapping
// (offset-limited basic, multi-layer steep march, and linear secant POM;
// Kaneko et al. 2001; Tatarchuk 2006).
//
// Selects the active displacement mode at runtime via `material.algoMode`
// (0 = offset-limited basic, 1 = steep layer march, 2 = secant POM) so test
// harnesses can mutate algoMode + heightScale on MaterialAsset.paramValues
// without recompiling or re-registering the shader.
//
// Per-shader-derived BGL: the paramSchema declares THREE texture fields
// (baseColorTexture / normalTexture / heightTexture). The engine derives the
// @group(1) material BGL from that schema — bindings are sampler-first and user
// bindings stop at 6 (the engine reserves @binding(7..) for IBL + emissive/AO).

// UBO @binding(0): the record-stage schema overlay projects `baseColor` ->
// f32[0..3] and the first two f32 schema entries -> f32[4], f32[5]
// (`heightScale`, `algoMode`). Fixed Blinn-Phong lighting constants keep the
// displacement depth cue unambiguous in regression tests.
const LIGHT_POS   : vec3<f32> = vec3<f32>(0.5, 1.0, 0.3);
const LIGHT_COLOR : vec3<f32> = vec3<f32>(1.0, 1.0, 1.0);
const SHININESS   : f32       = 32.0;
const AMBIENT_K   : f32       = 0.1;
const SPECULAR_K  : f32       = 0.2;

const ALGO_BASIC : f32 = 0.0;
const ALGO_STEEP : f32 = 1.0;
const ALGO_POM   : f32 = 2.0;

// Grazing-angle adaptive raymarch step bounds (Tatarchuk 2006).
const MIN_MARCH_LAYERS : f32 = 8.0;
const MAX_MARCH_LAYERS : f32 = 32.0;
const MAX_MARCH_STEPS  : i32 = 64;

struct VsIn {
  @location(0) pos     : vec3<f32>,
  @location(1) normal  : vec3<f32>,
  @location(2) uv      : vec2<f32>,
  @location(3) tangent : vec4<f32>,
};

struct VsOut {
  @builtin(position) clip            : vec4<f32>,
  @location(0)       uv              : vec2<f32>,
  @location(1)       tangentViewPos  : vec3<f32>,
  @location(2)       tangentFragPos  : vec3<f32>,
  @location(3)       tangentLightPos : vec3<f32>,
};

@vertex
fn vs_main(in : VsIn, @builtin(instance_index) idx : u32) -> VsOut {
  let world = meshes[idx].worldFromLocal * vec4<f32>(in.pos, 1.0);
  let worldPos = world.xyz;

  // Build world-to-tangent matrix from per-vertex normal + tangent handedness.
  let n = normalize(transformNormal(meshes[idx].worldFromLocal, in.normal));
  let t = normalize((meshes[idx].worldFromLocal * vec4<f32>(in.tangent.xyz, 0.0)).xyz);
  let b = cross(n, t) * in.tangent.w;
  let worldToTangent = transpose(mat3x3<f32>(t, b, n));

  var out : VsOut;
  out.clip = view.worldViewProj * world;
  out.uv = in.uv;
  out.tangentViewPos = worldToTangent * view.cameraPos;
  out.tangentFragPos = worldToTangent * worldPos;
  out.tangentLightPos = worldToTangent * LIGHT_POS;
  return out;
}

fn sampleHeight(uv : vec2<f32>) -> f32 {
  // textureSampleLevel (explicit LOD 0) is mandatory inside the march loop:
  // WGSL forbids implicit-LOD textureSample under non-uniform control flow.
  return textureSampleLevel(heightTexture, heightTexture_sampler, uv, 0.0).r;
}

// LOD-0 implicit-LOD read used ONLY in the uniform-control-flow basic path.
// Its purpose beyond basic mapping: a single `textureSample` use makes naga
// reflect heightTexture as `float` / heightSampler as `filtering` (matching
// the engine's derive(paramSchema).bglEntries, which always emits filtering
// samplers). Without one implicit-LOD use, an explicit-LOD-only texture
// reflects as `unfilterable-float` + `non-filtering` and fails the build-time
// paramSchema-vs-WGSL binding check.
fn sampleHeightFiltered(uv : vec2<f32>) -> f32 {
  return textureSample(heightTexture, heightTexture_sampler, uv).r;
}

// Offset-limited single-tap parallax mapping (Welsh 2004).
fn parallaxBasic(uv : vec2<f32>, viewDir : vec3<f32>) -> vec2<f32> {
  // Uniform control flow here -> implicit-LOD textureSample anchors filtering reflection.
  let depth = sampleHeightFiltered(uv);
  return uv - viewDir.xy * (depth * material.heightScale);
}

// Raymarch heightfield depth layers along the tangent-space view ray.
fn marchHeightfield(uv : vec2<f32>, viewDir : vec3<f32>, refineSecant : bool) -> vec2<f32> {
  let layerCount = mix(MAX_MARCH_LAYERS, MIN_MARCH_LAYERS, clamp(abs(viewDir.z), 0.0, 1.0));
  let stepDepth = 1.0 / layerCount;
  let safeViewZ = select(-max(abs(viewDir.z), 1e-4), max(abs(viewDir.z), 1e-4), viewDir.z >= 0.0);
  let uvStep = (viewDir.xy / safeViewZ) * (material.heightScale / layerCount);

  var rayDepth = 0.0;
  var cursorUv = uv;
  var surfaceDepth = sampleHeight(cursorUv);
  for (var stepIdx = 0; stepIdx < MAX_MARCH_STEPS; stepIdx = stepIdx + 1) {
    if (rayDepth >= surfaceDepth) {
      break;
    }
    cursorUv = cursorUv - uvStep;
    surfaceDepth = sampleHeight(cursorUv);
    rayDepth = rayDepth + stepDepth;
  }
  if (!refineSecant) {
    return cursorUv;
  }
  let prevUv = cursorUv + uvStep;
  let depthAfter = surfaceDepth - rayDepth;
  let depthBefore = sampleHeight(prevUv) - (rayDepth - stepDepth);
  let denom = depthAfter - depthBefore;
  let alpha = select(0.0, clamp(depthAfter / denom, 0.0, 1.0), abs(denom) > 1e-6);
  return mix(cursorUv, prevUv, alpha);
}

fn parallaxSteep(uv : vec2<f32>, viewDir : vec3<f32>) -> vec2<f32> {
  return marchHeightfield(uv, viewDir, false);
}

fn parallaxOcclusion(uv : vec2<f32>, viewDir : vec3<f32>) -> vec2<f32> {
  return marchHeightfield(uv, viewDir, true);
}

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let viewDir = normalize(in.tangentViewPos - in.tangentFragPos);

  // Algorithm dispatch by material.algoMode (f32-encoded; D-4). algoMode is a
  // discrete switch, so threshold compares are exact for the 0/1/2 values the
  // demo writes.
  var texCoords = in.uv;
  if (material.algoMode < ALGO_STEEP + 0.5) {
    if (material.algoMode < ALGO_BASIC + 0.5) {
      texCoords = parallaxBasic(in.uv, viewDir);
    } else {
      texCoords = parallaxSteep(in.uv, viewDir);
    }
  } else {
    texCoords = parallaxOcclusion(in.uv, viewDir);
  }

  // Trim displaced coordinates outside the [0, 1] tile silhouette.
  if (texCoords.x > 1.0 || texCoords.y > 1.0 || texCoords.x < 0.0 || texCoords.y < 0.0) {
    discard;
  }

  // Tangent-space normal from the normal map (RG decode reuses the engine
  // helper; z is reconstructed under the unit-length constraint).
  let normalRg = textureSample(normalTexture, normalTexture_sampler, texCoords).rg;
  let n = decodeTangentSpaceNormalRg(normalRg);

  let color = textureSample(baseColorTexture, baseColorTexture_sampler, texCoords).rgb * material.baseColor.rgb;

  let lightDir = normalize(in.tangentLightPos - in.tangentFragPos);
  let halfwayDir = normalize(lightDir + viewDir);

  let ambient = AMBIENT_K * color;
  let diff = max(dot(lightDir, n), 0.0);
  let diffuse = diff * color * LIGHT_COLOR;
  let spec = pow(max(dot(n, halfwayDir), 0.0), SHININESS);
  let specular = SPECULAR_K * spec * LIGHT_COLOR;

  return vec4<f32>(ambient + diffuse + specular, 1.0);
}
