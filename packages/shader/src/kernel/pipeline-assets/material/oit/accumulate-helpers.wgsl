
fn oitLinearizeReverseZDepth(depth : f32, projection : vec4<f32>) -> f32 {
  let near = max(projection.x, 1e-4);
  let far = projection.y;
  let z = clamp(depth, 0.0, 1.0);
  if (projection.z > 0.5) {
    let safeFar = max(far, near + 1e-4);
    return max(safeFar - z * (safeFar - near), 0.0);
  }
  if (far > near && far < 1.0e30) {
    return select(near / (z + (1.0 - z) * (near / far)), far, z == 0.0);
  }
  // Infinite Reverse-Z perspective: z = near / viewDepth -> viewDepth = near / max(z, 1e-6).
  return near / max(z, 1e-6);
}

fn oitAccumulateViewDepth(
  premultipliedColor : vec3<f32>,
  alpha : f32,
  viewDepth : f32,
) -> OitOutput {
  if (!(alpha > 0.0)) {
    discard;
  }
  let a = min(alpha, 1.0);
  let w = a * oitDepthWeight(viewDepth) * OIT_STORAGE_SCALE;
  var output : OitOutput;
  output.accum = vec4<f32>(premultipliedColor * w, a);
  output.weight = vec4<f32>(a * w, 0.0, 0.0, a);
  return output;
}

fn oitAccumulateProjected(
  premultipliedColor : vec3<f32>,
  alpha : f32,
  fragDepth : f32,
  projection : vec4<f32>,
) -> OitOutput {
  let viewDepth = oitLinearizeReverseZDepth(fragDepth, projection);
  return oitAccumulateViewDepth(premultipliedColor, alpha, viewDepth);
}

// Reverse-Z infinite-safe WBOIT accumulation helper taking straight HDR litColor,
// alpha in [0, 1], and hardware Reverse-Z fragment depth (1.0 = near, 0.0 = far/infinite).
fn oitAccumulate(litColor : vec3<f32>, alpha : f32, fragDepth : f32) -> OitOutput {
  if (!(alpha > 0.0)) {
    discard;
  }
  let a = min(alpha, 1.0);
  let z = clamp(fragDepth, 0.0, 1.0);
  let revDepth = (1.0 - z) / max(z, 1e-4);
  return oitAccumulateViewDepth(litColor * a, a, revDepth);
}
