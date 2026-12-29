struct CloudFogFrame {
  relativeToClip: mat4x4f,
  colorDensity: vec4f,
  law: vec4f,        // height falloff, max opacity, start, end
  range: vec4f,      // cutoff distance, froxel near/far, excluded analytic distance
  lights: HeightFogLights,
  mode: vec4f,       // fog law, orthographic projection
};
@group(0) @binding(12) var cloud_distant: texture_2d<f32>;
@group(0) @binding(13) var cloud_linear: sampler;
@group(0) @binding(16) var<uniform> cloud_fog: CloudFogFrame;
#ifdef CLOUD_FROXEL
@group(0) @binding(20) var cloud_volume_fog: texture_3d<f32>;
#endif

fn cloud_screen_uv(clip: vec4f) -> vec2f {
  return clip.xy / max(1e-6,clip.w) * vec2f(0.5,-0.5) + 0.5;
}

// HeightFogCommon.ush and VolumetricRenderTarget.usf. Cloud RGB here is in
// physical units. Reprojection/trace own the conversion to frame exposure.
fn cloud_fog_transport(relative: vec3f, packed: vec4f) -> vec4f {
  let coverage = saturate(1.0 - packed.a);
  if coverage <= 0.0 { return packed; }
  let dist = length(relative);
  let limit = cloud_fog.range;
  var transmission = 1.0;
  var inscatter = vec3f(0.0);
  if cloud_fog.mode.x > 0.0 && dist > 0.0 && (limit.x <= 0.0 || dist <= limit.x) {
    let law = cloud_fog.law;
    let density = cloud_fog.colorDensity.w;
    let lights = cloud_fog.lights;
    var source = cloud_fog.colorDensity.xyz;
    if lights.ground.w > 0.0 {
      source += textureLoad(cloud_distant,vec2i(0),0).rgb * lights.ground.w;
    }
    if cloud_fog.mode.x == 1.0 {
      let start = clamp(max(limit.w,law.z),0.0,dist);
      let z = start / dist;
      let falloff = law.x * relative.y;
      let initial = height_fog_density(density,-falloff*z);
      let integral = initial * fogHeightIntegral(falloff*(1.0-z));
      let fog = height_fog_integrate(source,law.y,integral,dist-start,relative/dist,lights);
      transmission = fog.transmittance;
      inscatter = fog.inscatter;
    } else {
      if cloud_fog.mode.x == 2.0 {
        transmission = exp(-density*density*dist*dist);
      } else {
        transmission = 1.0-saturate((dist-law.z)/max(1e-6,law.w-law.z));
      }
      transmission = max(transmission,1.0-law.y);
      if lights.primary.w > 0.0 {
        source += lights.ground.rgb * lights.primary.w *
          pow(saturate(dot(relative / dist,lights.primary.xyz)),8.0);
      }
      inscatter = source * (1.0-transmission);
    }
  }
#ifdef CLOUD_FROXEL
  if limit.z > limit.y {
    let clip = cloud_fog.relativeToClip * vec4f(relative,1.0);
    let depth = select(clip.w,dist,cloud_fog.mode.y > 0.0);
    let norm = saturate((depth - limit.y)/(limit.z - limit.y));
    let size = vec3f(textureDimensions(cloud_volume_fog));
    let slice = pow(norm,2.0/3.0)*size.z;
    let halfTexel = 0.5/size;
    let uvw = clamp(vec3f(cloud_screen_uv(clip),(slice-0.5)/size.z), halfTexel, 1.0-halfTexel);
    let volume = mix(vec4f(0,0,0,1),textureSampleLevel(cloud_volume_fog,cloud_linear,uvw,0.0),saturate(slice));
    inscatter = volume.rgb + volume.a * inscatter;
    transmission *= volume.a;
  }
#endif
  return vec4f(transmission*packed.rgb + coverage*inscatter,packed.a);
}
