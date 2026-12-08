#define_import_path forgeax_material::thin_translucent

fn thinSheetTransmission(tint: vec3f, coating: f32, nv: f32, ior: f32) -> vec3f {
  let cosine = clamp(abs(nv) + 0.00001, 0.00001, 1.0);
  let r = (ior - 1.0) / (ior + 1.0);
  let f0 = r * r;
  let fc = pow(1.0 - cosine, 5.0);
  let f = mix(f0, clamp(50.0 * f0, 0.0, 1.0), fc);
  return (1.0 - coating) * (1.0 - f) * (1.0 - f) * pow(clamp(tint, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / cosine));
}

fn thinSheetRadiance(specular: vec3f, diffuseEmission: vec3f, coating: f32) -> vec3f {
  return specular + coating * diffuseEmission;
}

fn thinSheetFilterBlend(transmission: vec3f, coverage: f32, fogTransmission: vec3f) -> vec3f {
  return mix(vec3f(1.0), transmission * fogTransmission, coverage);
}

fn thinSheetRadianceBlend(radiance: vec3f, coverage: f32, fogTransmission: vec3f, inscatter: vec3f) -> vec3f {
  return coverage * (radiance * fogTransmission + inscatter);
}
