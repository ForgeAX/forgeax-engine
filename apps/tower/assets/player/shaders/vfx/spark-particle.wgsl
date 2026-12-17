#define_import_path souls_player::spark_particle

#import forgeax_view::common::{view, meshes, instances}
#import forgeax_material::parameters::{material}

// Procedural combat VFX billboard particle shader (zero external textures).
// Compatible with ForgeAX 4-BGL custom surface pipeline (`in.uv`, `in.worldNormal`, `material.*`).
// Unit-sphere quadrant encoding on `in.worldNormal` (100% invariant under `normalize(in.world_n)`):
//   n.x < 0 && n.y < 0   -> 0: metallic ballistic spark streak (warm orange + white-hot core)
//   n.x >= 0 && n.y < 0  -> 1: guard-break expanding white-silver shockwave ring
//   n.x < 0 && n.y >= 0  -> 2: dark crimson impact droplet
//   n.x >= 0 && n.y >= 0 -> 3: subtle golden hilt charge glint
//   n.z = sin(0.1 + 1.3 * ageNorm)

struct VsIn {
  @location(0) pos : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
};

struct VsOut {
  @builtin(position) clip : vec4<f32>,
  @location(0) worldPos : vec3<f32>,
  @location(1) worldNormal : vec3<f32>,
  @location(2) uv : vec2<f32>,
};

@vertex
fn vs_main(in : VsIn, @builtin(instance_index) idx : u32) -> VsOut {
  let localToWorld = meshes[0].worldFromLocal * instances[idx].localFromInstance;
  let world = localToWorld * vec4<f32>(in.pos, 1.0);
  var out : VsOut;
  out.clip = view.worldViewProj * world;
  out.worldPos = world.xyz;
  out.worldNormal = in.normal;
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let centered = in.uv * 2.0 - vec2<f32>(1.0, 1.0);
  let dist = length(centered);
  if (dist > 1.02) {
    discard;
  }

  let n = in.worldNormal;
  let ageNorm = clamp((asin(clamp(n.z, 0.0, 1.0)) - 0.1) / 1.3, 0.0, 1.0);
  let emissiveGain = max(0.0, material.emissiveScale);
  let fadeOut = (1.0 - ageNorm) * (1.0 - ageNorm);
  let baseAlpha = clamp(material.tint.a * (0.15 + 0.85 * fadeOut), 0.0, 1.0);

  var premulRgb = vec3<f32>(0.0);
  var outAlpha = 0.0;

  if (n.x < 0.0 && n.y < 0.0) {
    // 0: Metallic ballistic spark streak (white-hot pinpoint core + warm orange halo).
    let radial = length(vec2<f32>(centered.x * 1.65, centered.y));
    let core = exp(-radial * radial * 14.0);
    let halo = exp(-radial * radial * 3.4) * (1.0 - smoothstep(0.75, 1.0, radial));
    let mask = clamp(core + halo * 0.65, 0.0, 1.0);
    let sparkRgb = vec3<f32>(1.0, 0.58, 0.18) * material.tint.rgb;
    let hotCoreColor = mix(sparkRgb, vec3<f32>(1.0, 0.96, 0.86), core * 0.72);
    outAlpha = clamp(mask * baseAlpha * 0.45, 0.0, 1.0);
    premulRgb = hotCoreColor * mask * baseAlpha * (emissiveGain * 2.1);
  } else if (n.x >= 0.0 && n.y < 0.0) {
    // 1: Guard-break expanding white-silver shockwave ring.
    let targetR = mix(0.32, 0.84, ageNorm);
    let halfWidth = max(0.04, material.ringThickness * (1.0 - ageNorm * 0.45));
    let ringDist = abs(dist - targetR);
    let ringBand = 1.0 - smoothstep(halfWidth * 0.25, halfWidth, ringDist);
    let outerAura = exp(-ringDist * ringDist / max(0.001, halfWidth * halfWidth * 2.2)) * 0.42;
    let mask = clamp(ringBand + outerAura, 0.0, 1.0) * (1.0 - smoothstep(0.88, 1.0, dist));
    let ringRgb = vec3<f32>(0.90, 0.94, 1.0) * material.tint.rgb;
    outAlpha = clamp(mask * baseAlpha * 0.55, 0.0, 1.0);
    premulRgb = ringRgb * mask * baseAlpha * (emissiveGain * 1.8);
  } else if (n.x < 0.0 && n.y >= 0.0) {
    // 2: Dark crimson impact droplet (opaque-leaning premultiplied blend for deep arterial read).
    let softDrop = (1.0 - smoothstep(0.18, 0.96, dist));
    let innerBody = exp(-dist * dist * 3.2);
    let mask = clamp(softDrop * 0.72 + innerBody * 0.45, 0.0, 1.0);
    let hitRgb = vec3<f32>(0.42, 0.045, 0.055) * material.tint.rgb;
    outAlpha = clamp(mask * baseAlpha, 0.0, 1.0);
    premulRgb = hitRgb * (0.75 + 0.35 * innerBody) * emissiveGain * outAlpha;
  } else {
    // 3: Subtle golden hilt glint (sharp 4-point cross star + warm center bloom).
    let ax = abs(centered.x);
    let ay = abs(centered.y);
    let hBeam = exp(-ay * 18.0) * exp(-ax * 3.2);
    let vBeam = exp(-ax * 18.0) * exp(-ay * 3.2);
    let core = exp(-dist * dist * 11.0);
    let glint = clamp((core + (hBeam + vBeam) * 0.85) * (1.0 - smoothstep(0.75, 1.0, dist)), 0.0, 1.0);
    let glintRgb = vec3<f32>(1.0, 0.82, 0.36) * material.tint.rgb;
    let goldCore = mix(glintRgb, vec3<f32>(1.0, 0.97, 0.84), core * 0.65);
    outAlpha = clamp(glint * baseAlpha * 0.32, 0.0, 1.0);
    premulRgb = goldCore * glint * baseAlpha * (emissiveGain * 2.2);
  }

  if (outAlpha < 0.002 && max(premulRgb.r, max(premulRgb.g, premulRgb.b)) < 0.002) {
    discard;
  }

  return vec4<f32>(premulRgb, outAlpha);
}
