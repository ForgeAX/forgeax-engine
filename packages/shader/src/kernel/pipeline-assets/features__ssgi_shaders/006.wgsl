
__FX_TPL_0__
struct SsgiApplyUniforms {
  // x: aoStrength, y: giStrength, z: multiBounce (0|1), w: hasDiffuse (0|1)
  params: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_apply: SsgiApplyUniforms;
@group(0) @binding(1) var s_linear: sampler;
@group(0) @binding(2) var t_color: texture_2d<f32>;
@group(0) @binding(3) var t_ao: texture_2d<f32>;
@group(0) @binding(4) var t_gi: texture_2d<f32>;
@group(0) @binding(5) var t_diffuse: texture_2d<f32>;

fn multi_bounce_ao(ao: f32, albedo: vec3<f32>) -> vec3<f32> {
  let a = 2.0404 * albedo - vec3<f32>(0.3324);
  let b = -4.7951 * albedo + vec3<f32>(0.6417);
  let c = 2.7552 * albedo + vec3<f32>(0.6903);
  return max(vec3<f32>(ao), ((ao * a + b) * ao + c) * ao);
}

@fragment
fn fs_main(in: SsgiVsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base = textureLoad(t_color, px, 0);
  let ao_raw = clamp(textureSampleLevel(t_ao, s_linear, in.uv, 0.0).r, 0.0, 1.0);
  let gi_raw = max(textureSampleLevel(t_gi, s_linear, in.uv, 0.0).rgb, vec3<f32>(0.0));

  let ao_strength = max(u_apply.params.x, 0.0);
  let gi_strength = max(u_apply.params.y, 0.0);
  let has_diffuse = u_apply.params.w > 0.5;
  let albedo = select(
    clamp(base.rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
    clamp(textureSampleLevel(t_diffuse, s_linear, in.uv, 0.0).rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
    has_diffuse,
  );
  let ao_eff = mix(1.0, ao_raw, clamp(ao_strength, 0.0, 1.0));
  let ao_factor = select(vec3<f32>(ao_eff), multi_bounce_ao(ao_eff, albedo), u_apply.params.z > 0.5);
  let gi_albedo = select(vec3<f32>(1.0), albedo, has_diffuse);
  let lit = base.rgb * ao_factor + gi_raw * gi_albedo * gi_strength;
  return vec4<f32>(max(lit, vec3<f32>(0.0)), base.a);
}
