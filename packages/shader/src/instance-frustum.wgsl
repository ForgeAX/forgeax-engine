// One workgroup per indexed draw. Packed row IDs point at the original GPU scene,
// preserving transforms, instance attributes and source order in every view.
struct InstanceView {
  planes: array<vec4f, 6>,
  lo: vec3f,
  firstRow: u32,
  hi: vec3f,
  count: u32,
  draw: vec4u, // index count, first index, base vertex bits, output slot
}
struct SceneRow {
  world: mat4x4f,
  params0: vec4f,
  params1: vec4f,
}
struct IndexedArgs {
  indices: u32,
  instances: u32,
  firstIndex: u32,
  baseVertex: u32,
  firstInstance: u32,
}
@group(0) @binding(0) var<storage, read> views: array<InstanceView>;
@group(0) @binding(1) var<storage, read> scene: array<SceneRow>;
@group(0) @binding(2) var<storage, read_write> rows: array<u32>;
@group(0) @binding(3) var<storage, read_write> args: array<IndexedArgs>;

fn visible(view: InstanceView, m: mat4x4f) -> bool {
  let center = (m * vec4f((view.lo + view.hi) * 0.5, 1.0)).xyz;
  let extent = (view.hi - view.lo) * 0.5;
  let axes = transpose(mat3x3f(m[0].xyz, m[1].xyz, m[2].xyz));
  for (var i = 0u; i < 6u; i++) {
    let p = view.planes[i];
    let radius = dot(abs(axes * p.xyz), extent);
    if (dot(p.xyz, center) + p.w < -radius) { return false; }
  }
  return true;
}

var<workgroup> mask: atomic<u32>;
var<workgroup> size: u32;
@compute @workgroup_size(32)
fn compact(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let view = views[group.x];
  if (lane == 0u) { size = view.count; }
  let n = workgroupUniformLoad(&size);
  var kept = 0u;
  let bit = 1u << lane;
  for (var base = 0u; base < n; base += 32u) {
    if (lane == 0u) { atomicStore(&mask, 0u); }
    workgroupBarrier();
    let row = view.firstRow + base + lane;
    if (base + lane < n && visible(view, scene[row].world)) {
      atomicOr(&mask, bit);
    }
    workgroupBarrier();
    let bits = atomicLoad(&mask);
    workgroupBarrier();
    if ((bits & bit) != 0u) {
      rows[view.draw.w + kept + countOneBits(bits & (bit - 1u))] = row;
    }
    kept += countOneBits(bits);
  }
  if (lane == 0u) {
    args[group.x] = IndexedArgs(view.draw.x, kept, view.draw.y, view.draw.z, view.draw.w);
  }
}
