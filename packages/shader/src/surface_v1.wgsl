#define_import_path forgeax_material::surface_v1

// Engine-owned input ABI for authored Standard material surfaces.
struct SurfaceInput {
  positionOS : vec3<f32>,
  // Render space. A translated view shifts this position along with the camera.
  positionWS : vec3<f32>,
  // Triangle orientation is independent of the interpolated shading basis.
  geometricNormalWS : vec3<f32>,
  vertexNormalWS : vec3<f32>,
  tangentWS : vec4<f32>,
  viewDirectionWS : vec3<f32>,
  uv0 : vec2<f32>,
  uv1 : vec2<f32>,
  uv2 : vec2<f32>,
  uv3 : vec2<f32>,
  uv4 : vec2<f32>,
  uv5 : vec2<f32>,
  uv6 : vec2<f32>,
  uv7 : vec2<f32>,
  vertexColor : vec4<f32>,
  frontFacing : bool,
  // Conservative UV diameters for explicit ray-cone filtering; raster uses derivatives.
  uvFootprint0 : vec4<f32>,
  uvFootprint1 : vec4<f32>,
  // Linear object-to-world basis: object-space projection and normal maps.
  objectToWorld : mat3x3<f32>,
  // Renderer frame elapsed seconds; ray hit shading without a View uses zero.
  frameTime : f32,
  // Automatic surface texture mip bias for temporal upsampling; raster
  // sampling adds it; shadow, card and ray hit shading supply zero.
  materialTextureMipBias : f32,
  // Deterministic per-instance random in [0, 1); 0.0 for non-instanced objects.
  instanceRandom : f32,
  // Per-instance linear RGB tint from Instances.colors (default vec3(1.0)).
  instanceColor : vec3<f32>,
  // Per-instance custom float data count & payload offset (read via surfaceInstanceCustomData).
  instanceCustomDataCount : u32,
  instanceCustomDataOffset : u32,
};

// Use absolute coordinates for world-anchored patterns. Keep lighting in render space.
fn surfaceAbsolutePositionWS(input : SurfaceInput) -> vec3<f32> {
  var position = input.positionWS;
#ifdef KERNEL_SURFACE_SCENE_VIEW
  // The main view stores -camera even when the scene rows were never translated.
  if (u_view.subsurface_profile_meta.z != 0u) {
    position -= u_view.translated_world_origin.xyz;
  }
#endif
#ifdef KERNEL_SURFACE_SHADOW_VIEW
  position -= u_view.translated_world_origin.xyz;
#endif
#ifdef KERNEL_SURFACE_UNIFORM_VIEW
  position -= u_scene.translated_world_origin.xyz;
#endif
  return position;
}

// Surface output is consumed by the Standard BRDF and pass family.
struct SurfaceData {
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  metallic : f32,
  roughness : f32,
  emissive : vec3<f32>,
  occlusion : f32,
  opacity : f32,
  alphaClipThreshold : f32,
  // Temporal responsiveness in [0, 1] (per-pixel reactive anti-aliasing mask).
  // Raise it where the Surface animates without geometric motion, such as
  // scrolling or rippling normals: TAA keeps less color history there. It is
  // max-combined with the instance and coverage reactive lanes; 0 keeps them.
  // Read by the deferred G-buffer temporal lane; the forward temporal pass does
  // not evaluate the Surface, so forward-only materials keep their instance lane.
  reactive : f32,
#ifdef EYE_SHADING_MODEL
  // XYZ is the world iris plane normal, W is the iris mask.
  iris : vec4f,
#endif
#ifdef HAIR_SHADING_MODEL
  hairTangentWS : vec3f,
#endif
#ifdef THIN_TRANSLUCENT
  // Per-pixel linear transmittance and coverage, multiplied by the material factors.
  thinSheet : vec4<f32>,
#endif
#ifdef SUBSURFACE_SHADING_MODEL
  // Linear per-pixel transmittance RGB and scattering opacity multiplier.
  subsurface : vec4<f32>,
#endif
#ifdef SURFACE_DIFFUSE_TRANSMISSION
  // Compact deferred cutouts only. Linear tint and diffuse fraction, independent of coverage.
  diffuseTransmission : vec4<f32>,
#endif
};

// An optional `deform_vertex` moves the vertices of a Surface and computes
// values for its fragment stage:
//
//   fn deform_vertex(input : SurfaceVertexInput) -> SurfaceVertex
//
// It runs once per vertex on the authored object-space vertex, after morph
// targets and before texture displacement and skinning. The engine uses its
// result in every pass that draws the mesh: color, depth, shadow and
// velocity. The eight UV sets it returns are what `evaluate_surface` reads as
// `uv0`..`uv7`, so a set the material does not sample carries any two
// vertex-computed values to the fragment stage. A Surface with this function
// gives up the position-only depth paths and the proof that its vertices stay
// inside the mesh bounds. Start from `surfaceVertex(input)` and change what moves.
//
// Motion vectors for deformed vertices:
// - Pure time-dependent deformation: when `deform_vertex` reads `input.frameTime`
//   and no `deform_vertex_previous` is declared, passes that write motion vectors
//   evaluate `deform_vertex` a second time with `input.frameTime` set to the
//   preceding submitted frame's time. Passes that do not consume motion vectors
//   (shadow, depth-only, forward-only, coverage-only) skip previous evaluation.
// - Stateful or custom previous-frame deformation: declare the optional hook
//
//     fn deform_vertex_previous(input : SurfaceVertexInput) -> vec3<f32>
//
//   which receives the authored object-space vertex with `input.frameTime` set
//   to the preceding submitted sample's time and returns the preceding
//   object-space position from the producer's actual prior state. Only motion-
//   writing passes invoke it; shadow, depth and forward-only passes skip it.
struct SurfaceVertexInput {
  positionOS : vec3<f32>,
  normalOS : vec3<f32>,
  uv0 : vec2<f32>,
  uv1 : vec2<f32>,
  uv2 : vec2<f32>,
  uv3 : vec2<f32>,
  uv4 : vec2<f32>,
  uv5 : vec2<f32>,
  uv6 : vec2<f32>,
  uv7 : vec2<f32>,
  // Renderer frame elapsed seconds, as SurfaceInput.frameTime.
  frameTime : f32,
  // Deterministic per-instance random in [0, 1); 0.0 for non-instanced objects.
  instanceRandom : f32,
  // Per-instance custom float data count & payload offset (read via surfaceVertexInstanceCustomData).
  instanceCustomDataCount : u32,
  instanceCustomDataOffset : u32,
};

struct SurfaceVertex {
  positionOS : vec3<f32>,
  normalOS : vec3<f32>,
  uv0 : vec2<f32>,
  uv1 : vec2<f32>,
  uv2 : vec2<f32>,
  uv3 : vec2<f32>,
  uv4 : vec2<f32>,
  uv5 : vec2<f32>,
  uv6 : vec2<f32>,
  uv7 : vec2<f32>,
};

fn surfaceVertex(input : SurfaceVertexInput) -> SurfaceVertex {
  return SurfaceVertex(input.positionOS, input.normalOS, input.uv0,
    input.uv1, input.uv2, input.uv3, input.uv4, input.uv5, input.uv6, input.uv7);
}

#ifdef KERNEL_INSTANCE_PAYLOAD_AVAILABLE
fn _fx_instance_meta(obj_idx : u32) -> vec3<u32> {
  if (obj_idx < s_instance_payload[0u]) {
    let base = 1u + obj_idx * 3u;
    return vec3<u32>(
      s_instance_payload[base],
      s_instance_payload[base + 1u],
      s_instance_payload[base + 2u],
    );
  }
  return vec3<u32>(0u, 0u, 0u);
}
#endif

// Per-instance custom float lookup with out-of-range fallback value.
fn surfaceInstanceCustomData(input : SurfaceInput, index : u32, defaultValue : f32) -> f32 {
#ifdef KERNEL_INSTANCE_PAYLOAD_AVAILABLE
  if (index < input.instanceCustomDataCount) {
    return bitcast<f32>(s_instance_payload[input.instanceCustomDataOffset + index]);
  }
#endif
  return defaultValue;
}

// Per-instance 3-float vector custom data lookup with out-of-range fallback.
fn surfaceInstanceCustomData3(
  input : SurfaceInput,
  index : u32,
  defaultValue : vec3<f32>,
) -> vec3<f32> {
  return vec3<f32>(
    surfaceInstanceCustomData(input, index + 0u, defaultValue.x),
    surfaceInstanceCustomData(input, index + 1u, defaultValue.y),
    surfaceInstanceCustomData(input, index + 2u, defaultValue.z),
  );
}

// Vertex-stage per-instance custom float lookup for deform_vertex.
fn surfaceVertexInstanceCustomData(
  input : SurfaceVertexInput,
  index : u32,
  defaultValue : f32,
) -> f32 {
#ifdef KERNEL_INSTANCE_PAYLOAD_AVAILABLE
  if (index < input.instanceCustomDataCount) {
    return bitcast<f32>(s_instance_payload[input.instanceCustomDataOffset + index]);
  }
#endif
  return defaultValue;
}

// What the engine lit a Surface with, for an optional `finish_surface`:
//
//   fn finish_surface(input : SurfaceInput, surface : SurfaceData, lighting : SurfaceLighting) -> vec3<f32>
//
// A Surface module that also declares this function returns the color the
// pass writes, before fog and output encoding. `color` is what the engine
// would have written: the four lighting terms plus emission, with the
// material's physical layers applied. The terms themselves precede those
// layers, so a finish that rebuilds the color from them on a layered
// material drops the layers. Forward passes only: a deferred resolve has no
// per-material step, so a finishing Surface declares no deferred pass.
struct SurfaceLighting {
  color : vec3<f32>,
  directDiffuse : vec3<f32>,
  directSpecular : vec3<f32>,
  indirectDiffuse : vec3<f32>,
  indirectSpecular : vec3<f32>,
  emissive : vec3<f32>,
};

// Smooth normalized triplanar projection weights from a world- or object-space normal.
fn surfaceTriplanarWeights(normal : vec3<f32>, sharpness : f32) -> vec3<f32> {
  let p = max(sharpness, 0.001);
  let w = pow(max(abs(normal), vec3<f32>(1e-5)), vec3<f32>(p));
  return w / max(w.x + w.y + w.z, 1e-5);
}

// Screen-space derivative bump-map normal perturbation (Mikkelsen 2010, "Bump Mapping Unparametrized Surfaces") from a
// procedural scalar height field (UV-free, tangent-projected, handedness-invariant).
// Evaluates derivatives in uniform control flow; in non-fragment stages (vertex,
// compute, ray-hit) returns the normalized input normal unchanged.
fn surfacePerturbNormal(
  normalWS : vec3<f32>,
  positionWS : vec3<f32>,
  height : f32,
  strength : f32,
) -> vec3<f32> {
  let nLen = length(normalWS);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), normalWS / nLen, nLen > 1e-6);
#ifdef KERNEL_FRAGMENT_DERIVATIVES_AVAILABLE
  let dPdx = dpdx(positionWS);
  let dPdy = dpdy(positionWS);
  let dHdx = dpdx(height);
  let dHdy = dpdy(height);
  let r1 = cross(dPdy, n);
  let r2 = cross(n, dPdx);
  let det = dot(dPdx, r1);
  let absDet = abs(det);
  let surfGrad = select(-1.0, 1.0, det >= 0.0) * (dHdx * r1 + dHdy * r2);
  let perturbed = absDet * n - strength * surfGrad;
  let pLen = length(perturbed);
  let valid = absDet > 1e-10 && abs(strength) > 1e-6 && pLen > 1e-6;
  return select(n, perturbed / max(pLen, 1e-6), valid);
#else
  return n;
#endif
}

// Decodes an OpenGL tangent-space normal-map RGB sample ([0, 1]) into a unit
// world-space shading normal using `input.vertexNormalWS`, `input.tangentWS`
// (xyz tangent + handedness in w), and `input.frontFacing`. Uses zero screen-space
// derivatives (safe in Compute, Deferred, Forward, WebGL2, and Ray-Hit) and falls
// back cleanly to the face-oriented vertex normal when tangents are degenerate.
fn surfaceSampleNormalWS(
  input : SurfaceInput,
  normalMapRgb : vec3<f32>,
  strength : f32,
) -> vec3<f32> {
  let nLen2 = dot(input.vertexNormalWS, input.vertexNormalWS);
  let n0 = select(
    vec3<f32>(0.0, 1.0, 0.0),
    input.vertexNormalWS * inverseSqrt(nLen2),
    nLen2 > 1e-12,
  );
  let faceSign = select(-1.0, 1.0, input.frontFacing);
  let xy = normalMapRgb.xy * 2.0 - vec2<f32>(1.0);
  let z = sqrt(clamp(1.0 - dot(xy, xy), 0.0, 1.0));
  let scaled = vec3<f32>(xy * strength, z);
  let tn = select(vec3<f32>(0.0, 0.0, 1.0), scaled, dot(scaled, scaled) >= 1e-20);
  if (abs(input.tangentWS.w) > 1e-4) {
    let tProj = input.tangentWS.xyz - dot(input.tangentWS.xyz, n0) * n0;
    let tLen2 = dot(tProj, tProj);
    if (tLen2 > 1e-10) {
      let t0 = tProj * inverseSqrt(tLen2);
      let bSign = select(-1.0, 1.0, input.tangentWS.w >= 0.0);
      let b0 = cross(n0, t0) * bSign;
      let perturbed = t0 * tn.x + b0 * tn.y + n0 * tn.z;
      let pLen2 = dot(perturbed, perturbed);
      let worldN = select(n0, perturbed * inverseSqrt(pLen2), pLen2 > 1e-12);
      return worldN * faceSign;
    }
  }
  return n0 * faceSign;
}

// Scaling each edge before the cross preserves the plane normal at every
// representable world scale, including magnified microscopic geometry.
// Raster callers evaluate derivatives before clipping or alpha discard.
fn surfaceGeometryNormal(dx : vec3<f32>, dy : vec3<f32>, fallback : vec3<f32>) -> vec3<f32> {
  let scaleX = max(max(abs(dx.x), abs(dx.y)), abs(dx.z));
  let scaleY = max(max(abs(dy.x), abs(dy.y)), abs(dy.z));
  if (!(scaleX > 0.0 && scaleY > 0.0)) { return fallback; }
  let geometric = cross(dy / scaleY, dx / scaleX);
  let lengthSquared = dot(geometric, geometric);
  if (!(lengthSquared > 0.0)) { return fallback; }
  return geometric * inverseSqrt(lengthSquared);
}

/// Emission-only Surface for additive or translucent glow (Three: MeshBasicMaterial /
/// unlit ShaderMaterial). Black base colour, normal = view direction (no grazing Fresnel,
/// no backlit sun) and zero occlusion (no sky/IBL reflection), so the Standard BRDF adds
/// nothing but `emissive`. `opacity` is the blend alpha (0 for a pure `one`/`one` additive).
fn surfaceEmissionOnly(input : SurfaceInput, emissive : vec3<f32>, opacity : f32) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.0), input.viewDirectionWS, 0.0, 1.0, emissive, 0.0, opacity, 0.0, 0.0,
#ifdef EYE_SHADING_MODEL
  vec4f(0.0),
#endif
#ifdef HAIR_SHADING_MODEL
  vec3f(0.0),
#endif
#ifdef THIN_TRANSLUCENT
    vec4f(1.0),
#endif
#ifdef SUBSURFACE_SHADING_MODEL
    vec4f(1.0),
#endif
#ifdef SURFACE_DIFFUSE_TRANSMISSION
    vec4f(0.0),
#endif
  );
}
