// VolumetricCloud.usf, SHADER_SHADOW_PS. The near plane is outside the
// volume except for near-horizon views. Distances in the projection are m.
@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let map = shadow_frame.current;
  let uv = (input.position.xy * shadow_frame.pixel.x + shadow_frame.pixel.yz) / shadow_frame.trace.x;
  let origin = shadow_unproject(map,uv);
  let direction = -map.direction.xyz;
  let p = origin * 0.001 - cloud.planet.xyz * 0.001;
  let radius = length(p);
  let projection = dot(p,direction);
  let bottom = (cloud.planet.w + cloud.layer.x)*0.001;
  let top = cloud_sphere_interval(radius, projection, bottom+cloud.layer.y*0.001);
  if all(top == vec2f(-1.0)) { return vec4f(map.origin.w*0.001,0,0,1); }
  let inner = cloud_sphere_interval(radius,projection,bottom);
  var interval = max(vec2f(0.0),top);
  if !all(inner == vec2f(-1.0)) {
    if !all(inner > vec2f(0.0)) { return vec4f(0,0,0,1); }
    interval = vec2f(max(top.x,0.0),inner.x);
  }
  let near = interval.x * 1000.0;
  let end = interval.y * 1000.0;
  let samples = shadow_frame.trace.y;
  let ds = (end-near) / samples;
  let start = origin + direction * near;
  var acc = vec3f(0.0);
  var depth = vec3f(0.0);
  var hits = 0.0;
  var first = end;
  for (var i = 0.5; i < samples; i+=1.0) {
    let t = i * ds;
    let ctx = cloud_volume_context(start + direction*t,direction,t);
    let density = volumeConservativeDensity(ctx);
    if VOLUME_CONSERVATIVE && density.x <= 0.0 { continue; }
    let extinction = volumeSample(ctx,density).extinctionPerMeter;
    if any(extinction > vec3f(0.0)) {
      first = min(first,near+t);
      hits += 1.0;
    }
    acc += extinction;
    depth += extinction * ds;
  }
  let strength = shadow_frame.trace.z;
  let mean = strength * dot(acc / max(1.0,hits),vec3f(1.0/3.0));
  let opticalDepth = strength * dot(depth,vec3f(1.0/3.0));
  return vec4f(max(0.0,first*0.001 + shadow_frame.trace.w),mean,opticalDepth,1.0);
}
