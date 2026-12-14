#define_import_path souls_player::slash_ribbon

#import forgeax_view::common::{view, meshes, instances}
#import forgeax_material::parameters::{material}

// Procedural two-handed greatsword slash ribbon trail shader.
// UV.x: 0.0 = fresh leading blade edge, 1.0 = trailing tail.
// UV.y: 0.0 = blade base above crossguard, 1.0 = blade tip.
// Default palette: cold silver-white steel arc; full-charged R2 blends warm amber-gold along outer edge.

struct VsIn {
  @location(0) pos : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
};

struct VsOut {
  @builtin(position) clip : vec4<f32>,
  @location(0) worldPos : vec3<f32>,
  @location(1) uv : vec2<f32>,
};

@vertex
fn vs_main(in : VsIn, @builtin(instance_index) idx : u32) -> VsOut {
  let localToWorld = meshes[0].worldFromLocal * instances[idx].localFromInstance;
  let world = localToWorld * vec4<f32>(in.pos, 1.0);
  var out : VsOut;
  out.clip = view.worldViewProj * world;
  out.worldPos = world.xyz;
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let u = clamp(in.uv.x, 0.0, 1.0);
  let v = clamp(in.uv.y, 0.0, 1.0);

  // Soft feather near the crossguard base and blade tip; razor brightness near outer edge.
  let baseFade = smoothstep(0.0, 0.16, v);
  let tipFeather = 1.0 - smoothstep(0.95, 1.0, v);
  let bladeEdge = smoothstep(0.45, 0.96, v);

  // Wind-sheared longitudinal decay from fresh blade edge (u = 0) to trailing tail (u = 1).
  let tailDecay = pow(max(0.0, 1.0 - u), 1.9);
  let leadingEdgeFlash = exp(-u * 8.5);

  // Subtle procedural wind-shear striations along blade span (zero texture samples).
  let streakA = 0.5 + 0.5 * sin(v * 26.0 - u * 7.5);
  let streakB = 0.5 + 0.5 * sin(v * 47.0 + u * 4.2);
  let shearPattern = 0.72 + 0.18 * streakA + 0.10 * streakB;

  let bodyMask = baseFade * tipFeather * tailDecay * shearPattern;
  let edgeCore = bladeEdge * (0.45 + 0.55 * leadingEdgeFlash) * tailDecay;

  let chargeBlend = clamp(material.chargeMix, 0.0, 1.0);
  let edgeAccentMask = smoothstep(0.54, 0.97, v) * chargeBlend;

  // Cold silver-white default tint with warm amber-gold outer edge accent on full-charged R2.
  let baseLinear = material.baseColor.rgb;
  let chargedLinear = mix(baseLinear, material.chargeColor.rgb, edgeAccentMask);
  let razorBoost = 1.0 + edgeCore * material.emissiveGain + leadingEdgeFlash * 0.85;

  let alpha = clamp((bodyMask * 0.72 + edgeCore * 0.58) * material.baseColor.a, 0.0, 1.0);
  if (alpha < 0.002) {
    discard;
  }

  // Premultiplied alpha output compatible with SPRITE_PREMULTIPLIED_ALPHA_BLEND & HDR Bloom.
  let premulRgb = chargedLinear * razorBoost * alpha;
  return vec4<f32>(premulRgb, alpha);
}
