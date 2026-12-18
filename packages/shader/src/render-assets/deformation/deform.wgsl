
__FX_RTPL_0__
struct Point { @builtin(position) pos: vec4f, @location(0) @interpolate(flat) value: vec4u }
@vertex fn deform(@builtin(vertex_index) lane: u32,
  @location(0) a: vec4f, @location(1) b: vec4f, @location(2) c: vec4f,
  @location(3) address: vec4f, @location(4) normal: vec3f, @location(5) uv: vec2f, @location(6) tangent: vec4f) -> Point {
  let frame = reconstruct(vec3u(a.xyz), vec3f(a.w,b.xy), vec3f(b.zw,c.x), c.yzw, normal, tangent.xyz, tangent.w, u32(address.w));
  var word = vec4f(frame.position, frame.normal.x);
  if (lane == 1u) { word = vec4f(frame.normal.yz, uv); }
  if (lane == 2u) { word = vec4f(frame.tangent, tangent.w); }
  return Point(vec4f(address.x + f32(lane)*address.z, address.y, 0.0, 1.0), bitcast<vec4u>(word));
}
@fragment fn publish(in: Point) -> @location(0) vec4u { return in.value; }