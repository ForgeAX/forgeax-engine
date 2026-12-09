function nodePalette(binding: number, texture: boolean, volume: boolean) {
  const source = texture
    ? `@group(0) @binding(${binding}) var palette: texture_2d<u32>;
fn loadVector(i:u32) -> vec3f {
 let width=textureDimensions(palette).x;
 return bitcast<vec4f>(textureLoad(palette,vec2i(i32(i%width),i32(i/width)),0)).xyz;
}
fn loadNode(i:u32) -> ControlNode {return ControlNode(${volume ? 'loadVector(i),vec3f(0)' : 'loadVector(i*2u),loadVector(i*2u+1u)'});}`
    : `@group(0) @binding(${binding}) var<storage, read> palette: array<f32>;
fn loadVector(i:u32) -> vec3f {return vec3f(palette[i],palette[i+1u],palette[i+2u]);}
fn loadNode(i:u32) -> ControlNode {return ControlNode(${volume ? 'loadVector(i*3u),vec3f(0)' : 'loadVector(i*6u),loadVector(i*6u+3u)'});}`;
  return `
struct ControlNode { position: vec3f, normal: vec3f }
${source}
fn endpoint(a: ControlNode, b: ControlNode, c: ControlNode, weights: vec3f) -> vec3f {
  let d = weights.z;
  return (1.0-weights.x-weights.y) * (a.position + d*a.normal)
       + weights.x * (b.position + d*b.normal)
       + weights.y * (c.position + d*c.normal);
}
struct DeformedFrame { position: vec3f, normal: vec3f, tangent: vec3f }
fn reconstruct(ids: vec3u, positionWeights: vec3f, normalWeights: vec3f, tangentWeights: vec3f,
               fallbackNormal: vec3f, fallbackTangent: vec3f, handedness: f32, fourth: u32) -> DeformedFrame {
  ${
    volume
      ? `
  let origin = loadNode(ids.x).position;
  let edges = mat3x3f(loadNode(ids.y).position-origin,loadNode(ids.z).position-origin,loadNode(fourth).position-origin);
  let t = edges * normalWeights;
  let n = handedness * cross(t, edges * tangentWeights);
  var normal = fallbackNormal; var tangent = fallbackTangent;
  if (dot(n,n)>1e-12 && dot(t,t)>1e-12) {normal=normalize(n); tangent=normalize(t);}
  return DeformedFrame(origin+edges*positionWeights,normal,tangent);`
      : `
  let a = loadNode(ids.x); let b = loadNode(ids.y); let c = loadNode(ids.z);
  let p = endpoint(a, b, c, positionWeights);
  let normal = endpoint(a, b, c, normalWeights) - p;
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(normal, normal) > 1e-12) {
    n = normalize(normal);
    let tangent = endpoint(a, b, c, tangentWeights) - p;
    let projected = tangent - n*dot(n, tangent);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  return DeformedFrame(p, n, t);`
  }
}`;
}

export function deformationComputeShader(volume: boolean) {
  return `
${nodePalette(1, false, volume)}
@group(0) @binding(0) var<storage, read> bindingRows: array<f32>;
@group(0) @binding(2) var<storage, read_write> vertices: array<f32>;
fn row(i: u32) -> vec3f { return vec3f(bindingRows[i], bindingRows[i+1u], bindingRows[i+2u]); }
fn current(i: u32) -> vec3f { return vec3f(vertices[i], vertices[i+1u], vertices[i+2u]); }
fn store3(i: u32, v: vec3f) { vertices[i]=v.x; vertices[i+1u]=v.y; vertices[i+2u]=v.z; }
@compute @workgroup_size(64) fn deform(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x*${volume ? 13 : 12}u;
  let out = id.x*12u;
  if (i >= arrayLength(&bindingRows)) { return; }
  let frame = reconstruct(vec3u(row(i)), row(i+3u), row(i+6u), row(i+9u), current(out+3u), current(out+8u), vertices[out+11u], ${volume ? 'u32(bindingRows[i+12u])' : '0u'});
  store3(out, frame.position); store3(out+3u, frame.normal); store3(out+8u, frame.tangent);
}`;
}

export function deformationRasterShader(volume: boolean) {
  return `
${nodePalette(0, true, volume)}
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
@fragment fn publish(in: Point) -> @location(0) vec4u { return in.value; }`;
}
