#define_import_path forgeax_pbr::anisotropy

struct AnisotropicLobe {
  tangent : vec3<f32>,
  bitangent : vec3<f32>,
  alpha : vec2<f32>,
  viewOnAxes : vec2<f32>,
  viewMask : f32,
  strength : f32,
};

fn prepareAnisotropicLobe(
  normal : vec3<f32>, tangent : vec4<f32>, view : vec3<f32>, alpha : f32,
  direction : vec2<f32>, strength : f32, rotation : f32,
) -> AnisotropicLobe {
  let magnitude = saturate(abs(strength));
  let projected = tangent.xyz - normal * dot(tangent.xyz, normal);
  let lengthSquared = dot(projected, projected);
  if (magnitude == 0.0 || alpha >= 1.0 || !(lengthSquared >= 1e-8)) {
    return AnisotropicLobe();
  }
  let t = projected * inverseSqrt(lengthSquared);
  let b = cross(normal, t) * select(-1.0, 1.0, tangent.w >= 0.0);
  let rotationPeriodic = rotation - floor(rotation * (1.0 / 3.14159265) + 0.25) * 3.14159265;
  let c = cos(rotationPeriodic);
  let s = sin(rotationPeriodic);
  let rotated = vec2<f32>(c * direction.x - s * direction.y, s * direction.x + c * direction.y);
  let axis = normalize(t * rotated.x + b * rotated.y);
  let otherAxis = cross(normal, axis);
  // A negative Standard value exchanges the wide and narrow axes. glTF and
  // Three author nonnegative strength. Keep the Khronos roughness mapping.
  let wideAxis = select(otherAxis, axis, strength >= 0.0);
  let narrowAxis = cross(normal, wideAxis);
  let widths = vec2<f32>(mix(alpha, 1.0, magnitude * magnitude), alpha);
  let viewOnAxes = vec2<f32>(dot(view, wideAxis), dot(view, narrowAxis));
  let viewMask = length(vec3<f32>(widths * viewOnAxes, max(dot(normal, view), 1e-5)));
  return AnisotropicLobe(wideAxis, narrowAxis, widths, viewOnAxes, viewMask, magnitude);
}

// Anisotropic GGX NDF times height-correlated Smith visibility. Project the
// half vector from V+L so every light shares the same view terms and basis.
fn anisotropicDVisibility(
  lobe : AnisotropicLobe, light : vec3<f32>, viewDotLight : f32,
  nDotV : f32, nDotL : f32, nDotH : f32,
) -> f32 {
  if (nDotL <= 0.0) { return 0.0; }
  let lightOnAxes = vec2<f32>(dot(light, lobe.tangent), dot(light, lobe.bitangent));
  let halfOnAxes = (lobe.viewOnAxes + lightOnAxes) * inverseSqrt(max(2.0 + 2.0 * viewDotLight, 1e-8));
  let q = vec3<f32>(halfOnAxes / lobe.alpha, nDotH);
  let q2 = max(dot(q, q), 1e-8);
  let distribution = 1.0 / (3.14159265 * lobe.alpha.x * lobe.alpha.y * q2 * q2);
  let lightMask = nDotV * length(vec3<f32>(lobe.alpha * lightOnAxes, nDotL));
  return distribution * (0.5 / max(nDotL * lobe.viewMask + lightMask, 1e-5));
}

// Approximate the elliptical environment convolution with one prefiltered
// sample. This view-dependent normal belongs only to base specular sampling.
fn anisotropicReflectionNormal(
  normal : vec3<f32>, view : vec3<f32>, roughness : f32, lobe : AnisotropicLobe,
) -> vec3<f32> {
  if (lobe.strength == 0.0) { return normal; }
  let projected = view - lobe.bitangent * lobe.viewOnAxes.y;
  let lengthSquared = dot(projected, projected);
  if (lengthSquared < 1e-8) { return normal; }
  let keep = 1.0 - lobe.strength * (1.0 - roughness);
  let keep2 = keep * keep;
  let bent = mix(projected * inverseSqrt(lengthSquared), normal, keep2 * keep2);
  let bentLengthSquared = dot(bent, bent);
  if (bentLengthSquared < 1e-8) { return normal; }
  return bent * inverseSqrt(bentLengthSquared);
}
