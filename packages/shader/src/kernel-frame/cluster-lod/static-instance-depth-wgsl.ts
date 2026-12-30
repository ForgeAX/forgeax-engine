// Same reverse-Z, unpadded half-resolution levels as CLUSTER_DEPTH_REDUCE.
// Keep the full local box: ordinary instances need not have uniform scale.
export const STATIC_INSTANCE_DEPTH = /* wgsl */ `
struct Config {
  vp: mat4x4f,
  lo: vec4f,
  hi: vec4f,
  size: vec2u,
  count: u32,
  post: u32,
  indexCount: u32,
  firstIndex: u32,
}
@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage, read> levels: array<f32>;
@group(0) @binding(2) var<storage, read> pairs: array<mat4x4f>;
// Reuse the vertex region only after the first depth pass has consumed it.
// [8*N pose vectors][N pending flags][two padded indexed commands].
@group(0) @binding(3) var<storage, read_write> outputRows: array<vec4u>;

fn hidden(world: mat4x4f) -> bool {
  var lo = vec2f(1);
  var hi = vec2f(-1);
  var nearest = 0.0;
  for (var k=0u; k<8u; k++) {
    let corner = select(cfg.lo.xyz, cfg.hi.xyz, (vec3u(k)&vec3u(1,2,4))!=vec3u(0));
    let p = cfg.vp * (world * vec4f(corner,1));
    if (!(p.w>0.0 && p.z>0.0 && p.z<p.w)) { return false; }
    let q = p.xyz/p.w;
    lo = min(lo,q.xy);
    hi = max(hi,q.xy);
    nearest = max(nearest,q.z);
  }
  if (any(lo>=vec2f(1)) || any(hi<=vec2f(-1))) { return false; }
  let size = vec2f(cfg.size);
  let first = (vec2f(lo.x,-hi.y)*0.5+0.5)*size;
  let last = (vec2f(hi.x,-lo.y)*0.5+0.5)*size;
  var a = vec2u(max(vec2f(0),floor(first)-1.0))/2u;
  var b = vec2u(min(size-1.0,ceil(last)))/2u;
  var dim = (cfg.size+1u)/2u;
  var start = 0u;
  while (any(b-a>=vec2u(4))) {
    start += dim.x*dim.y;
    dim = (dim+1u)/2u;
    a /= 2u;
    b /= 2u;
  }
  for (var y=a.y; y<=b.y; y++) {
    for (var x=a.x; x<=b.x; x++) {
      if (!(levels[start+y*dim.x+x]>nearest)) { return false; }
    }
  }
  return true;
}

var<workgroup> mask: array<atomic<u32>, 2>;
var<workgroup> survivors: array<u32, 64>;

@compute @workgroup_size(64)
fn partitionDepth(@builtin(local_invocation_index) lane: u32) {
  let n = cfg.count;
  if (lane < 2u) { atomicStore(&mask[lane], 0u); }
  workgroupBarrier();
  var chunkBase = 0u;
  for (var base = 0u; base < n; base += 64u) {
    let i = base + lane;
    var keep = false;
    if (i < n) {
      let flag = 8u * n + i;
      if (cfg.post == 0u) {
        keep = !hidden(pairs[2u * i]);
        outputRows[flag] = vec4u(u32(!keep), 0u, 0u, 0u);
      } else if (outputRows[flag].x != 0u) {
        keep = !hidden(pairs[2u * i]);
      }
    }
    if (keep) {
      atomicOr(&mask[lane >> 5u], 1u << (lane & 31u));
    }
    workgroupBarrier();
    let lo = atomicLoad(&mask[0]);
    let hi = atomicLoad(&mask[1]);
    let loCount = countOneBits(lo);
    let chunkCount = loCount + countOneBits(hi);
    if (keep) {
      let below = (1u << (lane & 31u)) - 1u;
      let rank = select(
        loCount + countOneBits(hi & below),
        countOneBits(lo & below),
        lane < 32u,
      );
      survivors[rank] = i;
    }
    workgroupBarrier();
    if (lane < 2u && chunkCount != 0u) { atomicStore(&mask[lane], 0u); }
    for (var t = lane; t < chunkCount * 8u; t += 64u) {
      let s = t >> 3u;
      let v = t & 7u;
      let srcIdx = survivors[s];
      outputRows[(chunkBase + s) * 8u + v] =
        bitcast<vec4u>(pairs[2u * srcIdx + (v >> 2u)][v & 3u]);
    }
    chunkBase += chunkCount;
    // All lanes must finish reading survivors and resetting mask before the next chunk.
    workgroupBarrier();
  }
  if (lane == 0u) {
    let arg = 9u * n + 2u * cfg.post;
    outputRows[arg] = vec4u(cfg.indexCount, chunkBase, cfg.firstIndex, 0u);
    outputRows[arg + 1u] = vec4u(0u);
  }
}
`;
