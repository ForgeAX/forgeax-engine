import { CLUSTER_LOD_WGSL_COMMON_HELPERS } from './cluster-lod-wgsl.js';

const VIEW = /* wgsl */ `
struct RasterView {
  vp:mat4x4f, size:vec2u, stride:u32, vertexWords:u32,
  edgeScale:f32, far:f32, flags:u32, firstVisible:u32,
}
@group(0) @binding(0) var<uniform> view:RasterView;
@group(0) @binding(1) var<storage,read> instances:array<ClusterLodSelectUniform>;
// The original 16-byte record stays immutable. Identity uses its address, not
// the reservation order of either raster bin.
@group(0) @binding(2) var<storage,read> visible:array<vec4u>;
`;

// One fixed, single-section group can reserve from both ends of the same
// allocation. The header also provides counts for asynchronous inspection.
const QUEUE = /* wgsl */ `
struct Bin {
  counts:array<u32,4>, // software, hardware, geometry candidates, failed
  work:array<u32,4>,   // software triangles, hardware triangles, clipped clusters, reserved
  records:array<u32>,
}
`;

export const CLUSTER_RASTER_BIN = /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
${VIEW}
struct Reservations {
  sw:atomic<u32>, hw:atomic<u32>, candidates:atomic<u32>, failed:atomic<u32>,
  swTris:atomic<u32>, hwTris:atomic<u32>, clipped:atomic<u32>, reserved:u32,
  records:array<u32>,
}
@group(0) @binding(3) var<storage,read> counts:array<ClusterLodCountersRead>;
@group(0) @binding(4) var<storage,read> groups:array<ClusterLodGroup>;
@group(0) @binding(5) var<storage,read> clusters:array<ClusterLodCluster>;
@group(0) @binding(6) var<storage,read> bounds:array<u32>;
@group(0) @binding(7) var<storage,read_write> bin:Reservations;
@group(0) @binding(8) var<storage,read> draws:array<ClusterLodIndirectDraw>;

@compute @workgroup_size(1)
fn clearBin(){
  atomicStore(&bin.sw,0u); atomicStore(&bin.hw,0u);
  atomicStore(&bin.candidates,0u); atomicStore(&bin.failed,0u);
  atomicStore(&bin.swTris,0u); atomicStore(&bin.hwTris,0u);
  atomicStore(&bin.clipped,0u);
}

// FXCL's optional static table has seven packed words. The box is local
// geometry. Only the size test uses the generating group's LOD sphere.
fn triple(i:u32)->vec3f{
  return bitcast<vec3f>(vec3u(bounds[i],bounds[i+1u],bounds[i+2u]));
}
fn wantsCompute(s:ClusterLodSelectUniform, c:ClusterLodCluster, p:u32)->bool{
  let m=s.worldMatrix;
  let direction=s.camForwardAndScale.xyz;
  let center=(m*vec4f(triple(p),1.0)).xyz-s.camOriginAndNear.xyz;
  let axis=vec3f(dot(direction,m[0].xyz),dot(direction,m[1].xyz),dot(direction,m[2].xyz));
  let radius=dot(abs(axis),triple(p+4u));
  let distance=dot(direction,center);
  if (!(distance-radius>s.camOriginAndNear.w && distance+radius<view.far)){
    atomicAdd(&bin.clipped,1u);
    return false;
  }
  let edge=abs(unpack2x16float(bounds[p+3u]).y);
  if (!(edge>0.0)){return false;}
  var sphere=c.bounds;
  if(c.producer!=0u){ sphere=groups[c.producer-1u].sphere; }
  let scale=max(max(length(m[0].xyz),length(m[1].xyz)),length(m[2].xyz));
  let projected=projectClusterLodSphere(sphere.xyz,sphere.w,m,s.camOriginAndNear.xyz,
    direction,scale,s.camOriginAndNear.w,(s.lodParamsU.y&1u)!=0u,0.0);
  return projected.x >= scale * edge * view.edgeScale;
}

@compute @workgroup_size(64)
fn binClusters(@builtin(global_invocation_id) id:vec3u) {
  let row=id.y;
  if(id.x>=view.stride){return;}
  if(row>=arrayLength(&counts) || row>=arrayLength(&instances) ||
     row*2u+1u>=arrayLength(&draws)){
    if(id.x==0u){atomicStore(&bin.failed,1u);}
    return;
  }
  let n=counts[row];
  // The selection owner keeps its paired draws. Do not reinterpret a
  // truncated cut or pick up stale records beyond the validated prefix.
  if (draws[row*2u+1u].indexCount!=0u || draws[row*2u].instanceCount!=1u ||
      draws[row*2u].indexCount!=n.used || n.failed!=0u || n.emittedClusters>view.stride ||
      n.used!=n.emittedTris*3u || (instances[row].lodParamsU.y&4u)!=0u){
    if(id.x==0u){atomicStore(&bin.failed,1u);}
    return;
  }
  if(id.x>=n.emittedClusters){return;}
  let slot=row*view.stride+id.x;
  if(slot>=arrayLength(&visible) || slot>=arrayLength(&bin.records)){
    atomicStore(&bin.failed,1u);return;
  }
  let record=visible[slot];
  let cid=record.x;
  if(cid>=arrayLength(&clusters) || cid>=arrayLength(&bounds)/7u){
    atomicStore(&bin.failed,1u);return;
  }
  let c=clusters[cid];
  if(c.producer>arrayLength(&groups) || c.producer!=record.y ||
      c.firstIndex!=record.z || c.indexCount!=record.w ||
      record.w==0u || record.w>384u || record.w%3u!=0u){
    atomicStore(&bin.failed,1u);return;
  }
  let candidate=wantsCompute(instances[row],c,cid*7u);
  if(candidate){atomicAdd(&bin.candidates,1u);}
  if(candidate && (view.flags&1u)!=0u){
    bin.records[atomicAdd(&bin.sw,1u)]=slot;
    atomicAdd(&bin.swTris,record.w/3u);
  }else{
    bin.records[arrayLength(&bin.records)-1u-atomicAdd(&bin.hw,1u)]=slot;
    atomicAdd(&bin.hwTris,record.w/3u);
  }
}
`;

export const CLUSTER_RASTER_PUBLISH = /* wgsl */ `${QUEUE}
@group(0) @binding(0) var<storage,read> bin:Bin;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u,2>;

@compute @workgroup_size(1)
fn publishBin(){
  let n=vec4u(bin.counts[0],bin.counts[1],bin.counts[2],bin.counts[3]);
  if (n.w!=0u || n.x+n.y>arrayLength(&bin.records)) {
    args[0]=vec4u(0); args[1]=vec4u(0);return;
  }
  // Keep indirect arguments separate from buffers bound for shader reads.
  var dispatch=vec3u(n.x,1u,1u);
  if(n.x>65535u){ dispatch=vec3u(128u,(n.x+127u)/128u,1u); }
  args[0]=vec4u(dispatch,0u);
  args[1]=vec4u(384u,n.y,0u,0u);
}
`;

const GEOMETRY = /* wgsl */ `${CLUSTER_LOD_WGSL_COMMON_HELPERS}
${VIEW}
${QUEUE}
@group(0) @binding(3) var<storage,read> bin:Bin;
@group(0) @binding(4) var<storage,read> indices:array<u32>;
@group(0) @binding(5) var<storage,read> positions:array<f32>;

fn clip(row:u32, index:u32)->vec4f{
  let at=indices[index]*view.vertexWords;
  let p=vec3f(positions[at],positions[at+1u],positions[at+2u]);
  let world=instances[row].worldMatrix*vec4f(p,1);
  return view.vp*world;
}
fn identity(slot:u32, tri:u32)->u32{
  return ((view.firstVisible+slot+1u)<<8u)|tri;
}
`;

// Depth-only work needs a single atomic word. Never split a visibility key
// into two independent writes, even when the device has no 64-bit atomics.
const VISIBILITY_WRITE = /* wgsl */ `
@group(0) @binding(6) var image:texture_storage_2d<r64uint,atomic>;
fn writeHit(pixel:vec2u,z:f32,key:u32){
  let packed=(u64(bitcast<u32>(z))<<32u)|u64(key);
  textureAtomicMax(image,vec2i(pixel),packed);
}
`;

const DEPTH_WRITE = /* wgsl */ `
@group(0) @binding(6) var<storage,read_write> depths:array<atomic<u32>>;
fn writeHit(pixel:vec2u,z:f32,key:u32){
  atomicMax(&depths[pixel.y*view.size.x+pixel.x],bitcast<u32>(z));
}
`;

const HARDWARE = /* wgsl */ `
struct Pulled {
  @builtin(position) position:vec4f,
  @location(0) @interpolate(flat) key:u32,
}
@vertex
fn pullCluster(@builtin(vertex_index) corner:u32,@builtin(instance_index) i:u32)->Pulled{
  let slot=bin.records[arrayLength(&bin.records)-1u-i];
  let record=visible[slot];
  if(corner>=record.w){return Pulled(vec4f(2,2,2,1),0u);}
  return Pulled(clip(slot/view.stride,record.z+corner),identity(slot,corner/3u));
}
@fragment
fn writeHardware(input:Pulled){
  writeHit(vec2u(input.position.xy),input.position.z,input.key);
}
`;

const SOFTWARE = /* wgsl */ `
fn project(row:u32,i:u32)->vec3f{
  let p=clip(row,i);
  let halfGrid=vec2f(view.size)*128.0;
  return vec3f(floor(p.xy/p.w*vec2f(halfGrid.x,-halfGrid.y)+(halfGrid+0.5)),p.z/p.w);
}

fn rasterTriangle(a:vec3f,b:vec3f,c:vec3f,key:u32){
  let ab=a.xy-b.xy;
  let ca=c.xy-a.xy;
  let det=ab.y*ca.x-ab.x*ca.y;
  let back=det>=0.0;
  if(det==0.0 || ((view.flags&2u)==0u && back)){return;}

  let lo=max(vec2i(0),vec2i(floor((min(a.xy,min(b.xy,c.xy))+127.0)/256.0)));
  let hi=min(min(vec2i(view.size)-1,lo+63),
             vec2i(floor((max(a.xy,max(b.xy,c.xy))-129.0)/256.0)));
  if(any(lo>hi)){return;}

  // Each component is the edge opposite the corresponding vertex. Rebase
  // before multiplying and compute the reciprocal area before top-left fill.
  let signOfFace=select(1.0,-1.0,back);
  let dx=vec3f(b.x-c.x,ca.x,ab.x)*signOfFace;
  let dy=vec3f(b.y-c.y,ca.y,ab.y)*signOfFace;
  let base=vec2f(lo)*256.0+128.0;
  let edges=dy*(vec3f(b.x,c.x,a.x)-base.x)-dx*(vec3f(b.y,c.y,a.y)-base.y);
  let unit=256.0/(edges.x+edges.y+edges.z);
  let slope=vec2f(b.z-a.z,c.z-a.z)*unit;
  let bias=clamp(dy+clamp(1.0-dx,vec3f(0),vec3f(1)),vec3f(0),vec3f(1));
  var left=(edges-bias)/256.0;
  let width=hi.x-lo.x;
  for(var y=lo.y;y<=hi.y;y++){
    var start=0;
    var end=width;
    // Scalar variant of the wide-triangle scanline path. No subgroup-size
    // assumption is required on backends without wave intrinsics.
    if(width>4){
      for(var i=0u;i<3u;i++){
        if(dy[i]<0.0){start=max(start,i32(ceil(left[i]/dy[i])));}
        if(dy[i]>0.0){end=min(end,i32(floor(left[i]/dy[i])));}
      }
    }
    var w=left-dy*f32(start);
    for(var x=start;x<=end;x++){
      if(all(w>=vec3f(0))){
        let z=a.z+slope.x*w.y+slope.y*w.z;
        writeHit(vec2u(vec2i(lo.x+x,y)),z,key);
      }
      w-=dy;
    }
    left+=dx;
  }
}

@compute @workgroup_size(64)
fn rasterClusters(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let i=group.x+128u*group.y;
  if(i>=bin.counts[0]){return;}
  let slot=bin.records[i];
  let record=visible[slot];
  let row=slot/view.stride;
  let flip=(view.flags&4u)!=0u;
  for(var tri=lane;tri<record.w/3u;tri+=64u){
    let offset=record.z+tri*3u;
    rasterTriangle(project(row,offset),project(row,offset+select(1u,2u,flip)),
                   project(row,offset+select(2u,1u,flip)),identity(slot,tri));
  }
}
`;

export function buildClusterRasterWgsl(
  path: 'hardware' | 'software',
  output: 'depth' | 'visibility',
): string {
  return (
    GEOMETRY +
    (output === 'visibility' ? VISIBILITY_WRITE : DEPTH_WRITE) +
    (path === 'hardware' ? HARDWARE : SOFTWARE)
  );
}
