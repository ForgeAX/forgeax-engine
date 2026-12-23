import { CLUSTER_LOD_WGSL_COMMON_HELPERS } from './cluster-lod-wgsl.js';

// Level zero covers 2x2 depth pixels. Each subsequent level occupies a disjoint
// range. Do not drop the last row or column of odd-sized render targets.
export const CLUSTER_DEPTH_REDUCE = /* wgsl */ `
@group(0) @binding(0) var<uniform> p: vec4u; // input size, source offset, destination offset
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> levels: array<f32>;

@compute @workgroup_size(8,8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  let size = (p.xy + 1u) / 2u;
  if (any(id.xy >= size)) { return; }
  var far = 1.0;
  for (var k=0u; k<4u; k++) {
    let q = min(id.xy*2u + vec2u(k&1u,k>>1u), p.xy-1u);
    if (p.w == 0u) {
      far = min(far,textureLoad(depth,vec2i(q),0));
    } else {
      far = min(far,levels[p.z + q.y*p.x + q.x]);
    }
  }
  levels[p.w+id.y*size.x+id.x] = far;
}
`;

// One workgroup owns a complete slot. Its validated full cut bounds both
// partitions together. Only static rows are eligible, so the previous view
// projection maps the same world-space geometry. Moving rows retain their cut.
export const CLUSTER_DEPTH_PARTITION = /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
struct Config {
  vp:mat4x4f,
  size:vec2u,
  stride:u32,
  post:u32,
  eligible:array<vec4u,64>,
}
@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage,read> levels:array<f32>;
@group(0) @binding(2) var<storage,read> params:array<ClusterLodSelectUniform>;
@group(0) @binding(3) var<storage,read> clusters:array<ClusterLodCluster>;
@group(0) @binding(4) var<storage,read_write> records:array<u32>;
@group(0) @binding(5) var<storage,read_write> counts:array<ClusterLodCountersRead>;
@group(0) @binding(6) var<storage,read_write> draws:array<ClusterLodIndirectDraw>;
@group(0) @binding(7) var<storage,read> src:array<u32>;
@group(0) @binding(8) var<storage,read_write> dst:array<u32>;

fn hidden(s:ClusterLodSelectUniform, sphere:vec4f) -> bool {
  let center = (s.worldMatrix*vec4f(sphere.xyz,1)).xyz;
  // Admission allows small deviations from a rigid uniform transform.
  // The support of the transformed sphere along each world axis is the
  // corresponding matrix row length, even when the LOD scale is averaged.
  let x = s.worldMatrix[0].xyz;
  let y = s.worldMatrix[1].xyz;
  let z = s.worldMatrix[2].xyz;
  let r = sphere.w * sqrt(x*x + y*y + z*z);
  var lo = vec2f(1);
  var hi = vec2f(-1);
  var nearest = 0.0;
  for(var k=0u;k<8u;k++){
    let corner = center+select(-r,r,(vec3u(k)&vec3u(1,2,4))!=vec3u(0));
    let p = cfg.vp*vec4f(corner,1);
    if(p.w<=0.0 || p.z>=p.w || p.z<0.0){return false;}
    let ndc = p.xyz/p.w;
    lo = min(lo,ndc.xy);
    hi = max(hi,ndc.xy);
    nearest = max(nearest,ndc.z);
  }
  let size = vec2f(cfg.size);
  let uvMin = vec2f(lo.x,-hi.y)*0.5+0.5;
  let uvMax = vec2f(hi.x,-lo.y)*0.5+0.5;
  var a: vec2u;
  var b: vec2u;
  if (any(lo>=vec2f(1)) || any(hi<=vec2f(-1))) {
    if ((cfg.post & 1u) != 0u) { return false; }
    // Predict even outside the previous frustum. Collapse an empty pixel-center
    // interval onto one valid edge texel of our unpadded half-resolution HZB.
    let first = min(vec2u(saturate(uvMin)*size+0.5),cfg.size-1u);
    let last = vec2u(max(vec2f(0),saturate(uvMax)*size-0.5));
    a = first/2u;
    b = max(first,last)/2u;
  } else {
    // Both passes keep the conservative footprint for boxes touching the view.
    a = vec2u(max(vec2f(0),floor(uvMin*size)-1.0))/2u;
    b = vec2u(min(size-1.0,ceil(uvMax*size)))/2u;
  }
  var dim = (cfg.size+1u)/2u;
  var start = 0u;
  while(any(b-a>=vec2u(4))){
    start += dim.x*dim.y;
    dim=(dim+1u)/2u;
    a=a/2u; b=b/2u;
  }
  for(var y=a.y;y<=b.y;y++){
    for(var x=a.x;x<=b.x;x++){
      if(!(levels[start+y*dim.x+x]>nearest)){return false;}
    }
  }
  return true;
}

var<workgroup> indices:atomic<u32>;
var<workgroup> kept:atomic<u32>;
var<workgroup> snapshot:vec4u;

// At most 64 survivors are reserved per round. Use the existing kept counter
// as a ticket ring, without changing the destination returned by indices.
var<workgroup> copies:array<vec3u,64>;

fn emitRecord(i:u32,k:u32,info:vec4u,post:bool,compact:bool) {
  let j=i*cfg.stride+k;
  // Compact batches reserve bit 31 for the post-pass queue. Mesh-local
  // cluster IDs fit in the storage binding (32 bytes per cluster).
  let base=select(j*4u,j,compact);
  let clusterRef=records[base];
  if(post){
    if(compact && (clusterRef&0x80000000u)==0u){return;}
    if(!compact && records[base+1u]!=0xffffffffu){return;}
  }
  let c=clusters[clusterRef&0x7fffffffu];
  if(hidden(params[i],c.bounds)){
    if(!post){
      if(compact){records[base]=clusterRef|0x80000000u;}
      else{records[base+1u]=0xffffffffu;}
    }
    return;
  }
  var range=vec2u(c.firstIndex,c.indexCount);
  if(!compact){range=vec2u(records[base+2u],records[base+3u]);}
  let offset=info.y+info.z+atomicAdd(&indices,range.y);
  let ticket=atomicAdd(&kept,1u);
  if(compact && !post){
    copies[ticket&63u]=vec3u(range,offset);
  }else{
    for(var t=0u;t<range.y;t++){ dst[offset+t]=src[range.x+t]; }
  }
}

@compute @workgroup_size(64)
fn partitionCut(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lane:u32) {
  let i=wg.x;
  if((cfg.eligible[i/128u][(i/32u)%4u] & (1u<<(i%32u)))==0u){return;}
  let post=(cfg.post&1u)!=0u;
  let compact=(cfg.post&2u)!=0u;
  if(lane==0u){
    let c=counts[i];
    // During the private depth interval emittedTris holds the original
    // record count. Restore it before the final indirect pair is published.
    let n=select(c.emittedClusters,c.emittedTris,post);
    snapshot=vec4u(n,draws[i*2u].firstIndex,select(0u,c.used,post),c.failed|draws[i*2u+1u].indexCount);
    atomicStore(&indices,0u);
    atomicStore(&kept,select(0u,c.emittedClusters,post));
  }
  let info=workgroupUniformLoad(&snapshot);
  if(info.w!=0u || info.x==0u){return;}
  if(compact && !post){
    var first=0u;
    for(var base=0u;base<info.x;base+=64u){
      if(base+lane<info.x){emitRecord(i,base+lane,info,post,compact);}
      workgroupBarrier();
      let end=atomicLoad(&kept);
      for(var ticket=first;ticket<end;ticket++){
        let span=copies[ticket&63u];
        for(var t=lane;t<span.y;t+=64u){dst[span.z+t]=src[span.x+t];}
      }
      // All lanes must consume this round before any ticket can be reused.
      workgroupBarrier();
      first=end;
    }
  }else{
    for(var k=lane;k<info.x;k+=64u){emitRecord(i,k,info,post,compact);}
    workgroupBarrier();
  }
  if(lane==0u){
    let added=atomicLoad(&indices);
    let total=info.z+added;
    counts[i]=ClusterLodCountersRead(total,0u,atomicLoad(&kept),select(info.x,total/3u,post));
    draws[i*2u]=ClusterLodIndirectDraw(added,1u,info.y+info.z,0,0u);
  }
}
`;
