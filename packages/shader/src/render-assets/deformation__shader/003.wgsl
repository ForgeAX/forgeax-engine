
__FX_RTPL_0__
@group(0) @binding(0) var<storage, read> bindingRows: array<f32>;
@group(0) @binding(2) var<storage, read_write> vertices: array<f32>;
fn row(i: u32) -> vec3f { return vec3f(bindingRows[i], bindingRows[i+1u], bindingRows[i+2u]); }
fn current(i: u32) -> vec3f { return vec3f(vertices[i], vertices[i+1u], vertices[i+2u]); }
fn store3(i: u32, v: vec3f) { vertices[i]=v.x; vertices[i+1u]=v.y; vertices[i+2u]=v.z; }
@compute @workgroup_size(64) fn deform(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x*__FX_RTPL_1__u;
  let out = id.x*12u;
  if (i >= arrayLength(&bindingRows)) { return; }
  let frame = reconstruct(vec3u(row(i)), row(i+3u), row(i+6u), row(i+9u), current(out+3u), current(out+8u), vertices[out+11u], __FX_RTPL_2__);
  store3(out, frame.position); store3(out+3u, frame.normal); store3(out+8u, frame.tangent);
}