struct ShadowProjection {
  origin: vec4f,
  right: vec4f,
  up: vec4f,
  direction: vec4f,
}
struct ShadowFrame {
  current: ShadowProjection,
  previous: ShadowProjection,
  trace: vec4f,       // width in texels, ray samples, strength, depth bias in km
  pixel: vec4f,       // pixel stride, offset, history validity
  filtering: vec4f,      // new frame weight, anchor moved, aperture, start height / extent
  anchors: array<vec4f,2>,
}
@group(0) @binding(10) var<uniform> shadow_frame: ShadowFrame;

fn shadow_unproject(projection: ShadowProjection, uv: vec2f) -> vec3f {
  let offset = (uv-0.5)*projection.right.w;
  return projection.origin.xyz + projection.right.xyz*offset.x + projection.up.xyz*offset.y;
}
#ifndef CLOUD_TRACE_SHADOW
@group(0) @binding(11) var raw_shadow: texture_2d<f32>;
#ifdef CLOUD_SHADOW_TEMPORAL
@group(0) @binding(12) var previous_shadow: texture_2d<f32>;
@group(0) @binding(13) var shadow_sampler: sampler;
#endif
#ifdef CLOUD_SKY_AO
@group(0) @binding(13) var shadow_sampler: sampler;
#endif

fn filter_cloud_map(coord:vec2i) -> vec3f {
#ifdef CLOUD_SHADOW_TEMPORAL
  let sampleCoord = coord/2;
  let current = textureLoad(raw_shadow,sampleCoord,0).rgb;
  if shadow_frame.pixel.w == 0.0 { return current; }
  let map = shadow_frame.current;
  let prev = shadow_frame.previous;
  let uv = (vec2f(coord)+0.5)/shadow_frame.trace.x;
  let world = shadow_unproject(map,uv) - map.direction.xyz*map.origin.w;
  let offset = world - prev.origin.xyz;
  let oldUv = vec2f(dot(offset,prev.right.xyz),dot(offset,prev.up.xyz))/prev.right.w + 0.5;
  var old = textureSampleLevel(previous_shadow,shadow_sampler,oldUv,0.0).rgb;
  if shadow_frame.filtering.y > 0.0 {
    let oldWorld = shadow_frame.anchors[1].xyz - prev.direction.xyz * old.x * 1000.0;
    old.x = dot(oldWorld-shadow_frame.anchors[0].xyz,-map.direction.xyz)*0.001;
  }
  if all(sampleCoord*2 + vec2i(shadow_frame.pixel.yz) == coord) {
    old = vec3f(current.x,mix(old.yz,current.yz,shadow_frame.filtering.x));
  }
  return max(old,vec3f(0.0));
#else
#ifdef CLOUD_SKY_AO
  let uv = (vec2f(coord)+0.5) / shadow_frame.trace.x;
  let aperture = shadow_frame.filtering.z;
  var accumulated = vec3f(0.0);
  // MainShadowFilterCS starts at half the reciprocal of the sample count.
  for (var i=0.125; i<4.0; i+=1.0) {
    let phi = 2.0*3.141592653589793*i/4.0;
    for (var j=0.125; j<4.0; j+=1.0) {
      let z = (1.0-aperture)+aperture*(j/4.0);
      let offset = vec2f(cos(phi),sin(phi))*sqrt(1.0-z*z) * shadow_frame.filtering.w / max(1e-7,z);
      let value = textureSampleLevel(raw_shadow,shadow_sampler,uv+offset,0.0);
      accumulated += vec3f(value.xy,exp(-value.z));
    }
  }
  return vec3f(accumulated.xy/16.0,select(100.0,-log(accumulated.z/16.0),accumulated.z>0.0));
#else
  let base = coord*2;
  let a = textureLoad(raw_shadow,base,0).rgb;
  let b = textureLoad(raw_shadow,base+vec2i(1,0),0).rgb;
  let c = textureLoad(raw_shadow,base+vec2i(1,1),0).rgb;
  let d = textureLoad(raw_shadow,base+vec2i(0,1),0).rgb;
  let total = a+b+c+d;
  let depth = vec4f(a.x,b.x,c.x,d.x);
  let deviation = dot(abs(depth-total.x),vec4f(0.25));
  return vec3f(total.x-deviation,total.yz*0.25);
#endif
#endif
}
#ifdef CLOUD_FILTER_COMPUTE
@group(0) @binding(14) var filtered_shadow: texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(8,8)
fn cs_main(@builtin(global_invocation_id) id: vec3u) {
  if all(id.xy < textureDimensions(filtered_shadow)) {
    textureStore(filtered_shadow,vec2i(id.xy),vec4f(filter_cloud_map(vec2i(id.xy)),1.0));
  }
}
#else
@fragment fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  return vec4f(filter_cloud_map(vec2i(input.position.xy)),1.0);
}
#endif
#endif
