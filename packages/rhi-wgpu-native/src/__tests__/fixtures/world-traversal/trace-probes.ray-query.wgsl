enable wgpu_ray_query;
const WORLD_HIT_NORMAL_EXACT: bool = true;
struct Ray { origin: vec3f, tMin: f32, direction: vec3f, tMax: f32, mask: vec4u }
struct Hit { state: vec4u, metrics: vec4f, position: vec4f, normal: vec4f }
struct Candidates { state: vec4u, ids: vec4u }
fn worldCandidateOnRay(id: u32, ray: Ray) -> bool { return true; }
@group(0) @binding(0) var tlas: acceleration_structure;
@group(0) @binding(2) var<storage,read> traversalInstances: array<vec4u>;
@group(0) @binding(3) var<storage,read> faceNormals: array<vec4f>;
// Geometry stays whole-Mesh and non-opaque. Qualification is placement-owned.
fn worldRayQueryOpaque(instance:u32, primitive:u32) -> bool {
 if(instance==0u || instance>=traversalInstances[0].z/4u){return false;}
 let row=traversalInstances[instance];
 if(primitive>=(row.z>>2u)){return false;}
 let mode=row.z&3u;
 if(mode<2u){return mode==0u;}
 if(mode!=2u){return false;}
 let word=row.w+(primitive>>5u);
 let first=traversalInstances[0].z;
 let count=traversalInstances[0].w;
 if(row.w<first || word<row.w || word-first>=count || word/4u>=arrayLength(&traversalInstances)){return false;}
 return ((traversalInstances[word/4u][word&3u]>>(primitive&31u))&1u)!=0u;
}

@group(0) @binding(1) var alphaMeta: texture_2d<u32>;
@group(0) @binding(4) var alphaAtlas: texture_2d<f32>;
fn worldAlphaMetaLoad(index: u32) -> vec4u {
 let dims=textureDimensions(alphaMeta);
 let x=index%dims.x;let y=index/dims.x;
 if(y>=dims.y){return vec4u(0u);}
 return textureLoad(alphaMeta,vec2i(i32(x),i32(y)),0);
}
fn worldAlphaWrap(v: f32, mode: u32) -> f32 {
 if(mode==1u){return clamp(v,0.0,1.0);}
 if(mode==2u){let t=fract(v*0.5)*2.0;return select(t,2.0-t,t>1.0);}
 return fract(v);
}
fn worldRayQueryHasUnprovedUnknown() -> bool {
 let header=worldAlphaMetaLoad(0u);
 if(header.x!=1296126795u){return true;}
 return header.w!=0u;
}
// Returns 1u (solid/confirmed hit), 0u (MASK cutout miss), or 2u (unproved unknown).
fn worldRayQueryCandidateCoverage(instance: u32, primitive: u32, bary: vec2f) -> u32 {
 if(worldRayQueryOpaque(instance,primitive)){return 1u;}
 let header=worldAlphaMetaLoad(0u);
 if(header.x!=1296126795u){return 2u;}
 let inst=worldAlphaMetaLoad(header.y+instance);
 if(inst.x==0xffffffffu || primitive>=inst.z){return 2u;}
 let triBase=inst.x+primitive*2u;
 let t0=worldAlphaMetaLoad(triBase);
 let t1=worldAlphaMetaLoad(triBase+1u);
 let matIdx=select(inst.y,t1.z,(inst.w&1u)!=0u);
 if(matIdx==0xffffffffu){return 2u;}
 let matBase=header.z+matIdx*3u;
 let m0=bitcast<vec4f>(worldAlphaMetaLoad(matBase));
 let m1=bitcast<vec4f>(worldAlphaMetaLoad(matBase+1u));
 let m2=worldAlphaMetaLoad(matBase+2u);
 let cutoff=bitcast<f32>(m2.x);
 let alphaFactor=bitcast<f32>(m2.y);
 var alpha=alphaFactor;
 if(m1.z>0.0 && m1.w>0.0){
  let w1=bary.x;let w2=bary.y;let w0=1.0-w1-w2;
  let uv=bitcast<vec2f>(t0.xy)*w0+bitcast<vec2f>(t0.zw)*w1+bitcast<vec2f>(t1.xy)*w2;
  let scaled=uv*m0.zw;
  let cs=unpack2x16float(m2.w);
  let xform=vec2f(scaled.x*cs.x-scaled.y*cs.y,scaled.x*cs.y+scaled.y*cs.x)+m0.xy;
  let wrapped=vec2f(worldAlphaWrap(xform.x,m2.z&3u),worldAlphaWrap(xform.y,(m2.z>>2u)&3u));
  let local=clamp(wrapped*m1.zw-vec2f(0.5),vec2f(0.0),m1.zw-vec2f(1.0));
  let lo=vec2i(floor(local));let hi=min(lo+vec2i(1),vec2i(m1.zw)-vec2i(1));
  let f=fract(local);let origin=vec2i(m1.xy);
  let a00=textureLoad(alphaAtlas,origin+lo,0).r;
  let a10=textureLoad(alphaAtlas,origin+vec2i(hi.x,lo.y),0).r;
  let a01=textureLoad(alphaAtlas,origin+vec2i(lo.x,hi.y),0).r;
  let a11=textureLoad(alphaAtlas,origin+hi,0).r;
  let texAlpha=mix(mix(a00,a10,f.x),mix(a01,a11,f.x),f.y);
  alpha*=texAlpha;
 }
 return select(0u,1u,alpha>cutoff);
}

fn traceWorldRayQuery(ray: Ray, maxSteps: u32, opaqueOccluderIsEnough: bool) -> Hit {
 var result=Hit(vec4u(0u,0u,0u,0xffffffffu),vec4f(ray.tMax,0,0,0),vec4f(ray.origin+ray.direction*ray.tMax,1),vec4f(0));
 if(ray.mask.x==0u){return result;}
 if(traversalInstances[0].x!=0u){result.state.x=4u;return result;}
 let allOpaque=traversalInstances[0].y==0u;
 var first=ray.tMin;
 var last=ray.tMax;
 // DXR triangle extents are open. Broaden only the hardware search, retaining
 // the original range for candidate admission. Zero stays native open-zero.
 if(!(first>=0.0) || !(last>first) || !(last<bitcast<f32>(0x7f7fffffu))){result.state.x=4u;return result;}
 if(first>0.0){first=bitcast<f32>(bitcast<u32>(first)-1u);}
 last=bitcast<f32>(bitcast<u32>(last)+1u);
 var query: ray_query;
 var forceOpaque=allOpaque;
 let opaqueFlags=select(RAY_FLAG_FORCE_OPAQUE,RAY_FLAG_FORCE_OPAQUE|RAY_FLAG_TERMINATE_ON_FIRST_HIT,opaqueOccluderIsEnough);
 rayQueryInitialize(&query,tlas,RayDesc(select(0u,opaqueFlags,forceOpaque),ray.mask.x&0xffu,first,last,ray.origin,ray.direction));
 var steps=0u;
 var sawUnknown=false;
 var minUnknownT=last;
 loop {
  if(steps>=maxSteps){result.state.x=4u;return result;}
  steps++;
  if(!rayQueryProceed(&query)){
   let committed=rayQueryGetCommittedIntersection(&query);
   if(forceOpaque && committed.kind==RAY_QUERY_INTERSECTION_TRIANGLE && (committed.t<ray.tMin || committed.t>ray.tMax)){
    // An outer auto-commit may hide an in-range surface. Every World BLAS is
    // non-opaque, so removing FORCE_OPAQUE restores filtered candidate callbacks.
    // Reuse the same query and shared Proceed budget; never accept the outer hit.
    forceOpaque=false;
    rayQueryInitialize(&query,tlas,RayDesc(0u,ray.mask.x&0xffu,first,last,ray.origin,ray.direction));
    continue;
   }
   break;
  }
  let candidate=rayQueryGetCandidateIntersection(&query);
  if(candidate.kind==RAY_QUERY_INTERSECTION_TRIANGLE && candidate.t>=ray.tMin && candidate.t<=ray.tMax){
   let coverage=select(2u,worldRayQueryCandidateCoverage(candidate.instance_custom_data,candidate.primitive_index,candidate.barycentrics),candidate.geometry_index==0u);
   if(coverage==1u){
    rayQueryConfirmIntersection(&query);
    if(opaqueOccluderIsEnough){rayQueryTerminate(&query);}
   }else if(coverage==2u){
    sawUnknown=true;
    minUnknownT=min(minUnknownT,candidate.t);
   }
  }
 }
 let c=rayQueryGetCommittedIntersection(&query);
 result.state.z=steps;
 // A shadow needs existence, not the closest hit. A qualified solid hit
 // already proves zero visibility, even if a nearer unproved candidate is unknown.
 if(!allOpaque && !(opaqueOccluderIsEnough && c.kind==RAY_QUERY_INTERSECTION_TRIANGLE)){
  // Query 1 visited every non-opaque candidate strictly nearer than any
  // committed solid hit (and every candidate in [tMin, tMax] on a miss).
  // Only an exact closest-hit tie at c.t can hide an unproved unknown after confirming c.t.
  if(c.kind!=RAY_QUERY_INTERSECTION_TRIANGLE){
   if(sawUnknown){
    result.state.x=4u;
    result.metrics.x=minUnknownT;
    return result;
   }
  }else if(sawUnknown && minUnknownT<=c.t){
   result.state.x=4u;
   result.metrics.x=minUnknownT;
   return result;
  }else if(worldRayQueryHasUnprovedUnknown()){
   let tieMin=select(first,max(first,bitcast<f32>(bitcast<u32>(c.t)-1u)),c.t>0.0);
   let tieMax=bitcast<f32>(bitcast<u32>(c.t)+1u);
   var unresolved: ray_query;
   rayQueryInitialize(&unresolved,tlas,RayDesc(0u,ray.mask.x&0xffu,tieMin,tieMax,ray.origin,ray.direction));
   loop {
    if(steps>=maxSteps){result.state.x=4u;return result;}
    steps++;
    if(!rayQueryProceed(&unresolved)){break;}
    let candidate=rayQueryGetCandidateIntersection(&unresolved);
    if(candidate.kind==RAY_QUERY_INTERSECTION_TRIANGLE && candidate.t>=ray.tMin && candidate.t<=c.t){
     let coverage=select(2u,worldRayQueryCandidateCoverage(candidate.instance_custom_data,candidate.primitive_index,candidate.barycentrics),candidate.geometry_index==0u);
     if(coverage==2u){
      result.state.x=4u;
      result.metrics.x=candidate.t;
      return result;
     }
    }
   }
  }
 }
 if(c.kind!=RAY_QUERY_INTERSECTION_TRIANGLE){return result;}
 if(c.geometry_index!=0u || c.instance_custom_data==0u || c.instance_custom_data>=traversalInstances[0].z/4u){result.state.x=4u;return result;}
 let row=traversalInstances[c.instance_custom_data];
 if(c.primitive_index>=(row.z>>2u)){result.state.x=4u;return result;}
 let face=faceNormals[row.y+c.primitive_index];
 let local=face.xyz;
 let n=vec3f(dot(c.world_to_object[0],local),dot(c.world_to_object[1],local),dot(c.world_to_object[2],local));
 result.state=vec4u(1u,0u,steps,row.x);
 result.metrics=vec4f(c.t,0,0,1);
 result.position=vec4f(ray.origin+ray.direction*c.t,1);
 let normal=n/max(length(n),1e-20);
 // Exact coincident opposite windings cover both sides of the same plane.
 // A closest-hit tie must not turn that surface into an ordinary backface.
 result.normal=vec4f(select(normal,-normal,face.w!=0.0&&dot(ray.direction,normal)>0.0),0);
 return result;
}
fn traceWorld(ray: Ray, maxSteps: u32, minStepFactor: f32) -> Hit {
 return traceWorldRayQuery(ray,maxSteps,false);
}
fn traceWorldVisibility(ray: Ray, maxSteps: u32, minStepFactor: f32) -> Hit {
 return traceWorldRayQuery(ray,maxSteps,true);
}
fn worldHitCandidates(hit: Hit) -> Candidates {
 var out=Candidates(vec4u(0u,0u,hit.state.x,0u),vec4u(0xffffffffu));
 if(hit.state.x==1u){out.state=vec4u(1u,0u,hit.state.x,1u);out.ids.x=hit.state.w;}
 return out;
}

// Match ray-raster-source/ray-path-tracer exact receiver precision. A field
// voxel clearance can skip a nearby triangle and change the first surface.
fn worldSurfaceOrigin(position: vec3f, normal: vec3f, fieldBias: f32) -> vec3f {
 let bias = max(1e-4, max(max(abs(position.x), abs(position.y)), abs(position.z)) * 1e-5);
 return position + normal * bias;
}

@group(0) @binding(5) var<storage,read> cards: array<Card>;
@group(0) @binding(6) var<storage,read> cardLit: array<vec4f>;
@group(0) @binding(7) var<storage,read_write> probeRays: array<ProbeRay>;
@group(0) @binding(8) var<uniform> probeField: Field;
@group(0) @binding(16) var<storage,read> probeOrigins: array<ProbeOrigin>;
@group(0) @binding(9) var<uniform> frame: Frame;
@group(0) @binding(10) var<uniform> settings: vec4u;
@group(0) @binding(11) var albedo: texture_2d<f32>;
@group(0) @binding(12) var normal: texture_2d<f32>;
@group(0) @binding(13) var emission: texture_2d<f32>;
@group(0) @binding(14) var f0: texture_2d<f32>;
@group(0) @binding(15) var cardDepth: texture_depth_2d;


struct Frame { schedule: vec4u, cards: vec4u, atlas: vec4u, environment: vec4f, trace: vec4f, gather: vec4u, query: vec4u, expectedSource:vec4u }
struct Field { originSpacing: vec4f, dimensionsCount: vec4u, bias: vec4f, levels: vec4u, window: array<vec4i,4>, validMin: array<vec4i,4>, validMax: array<vec4i,4> }
struct CardSurface { position: vec3f, mask: u32, normal: vec3f, valid: u32, albedo: vec4f, emission: vec4f }
struct ProbeRay { radianceDistance: vec4f, directionStatus: vec4f }
struct ProbeOrigin { position: vec3f, probe: u32, updates: u32 }
fn linearId(gid: vec3u, groups: vec3u) -> u32 { return gid.x + gid.y * groups.x * 64u; }
fn probeScale(probe: u32) -> f32 { return f32(1u<<(probe/probeField.levels.y)); }
// Toroidal decode: storage slot p of level l holds the window cell congruent to p.
fn probePosition(probe: u32) -> vec3f {
 let level=probe/probeField.levels.y;let local=probe%probeField.levels.y;
 let d=probeField.dimensionsCount.xyz;let di=vec3i(d);
 let p=vec3i(vec3u(local%d.x,(local/d.x)%d.y,local/(d.x*d.y)));
 let w=probeField.window[level].xyz;
 let c=w+(((p-w)%di)+di)%di;
 return probeField.originSpacing.xyz+vec3f(c)*(probeField.originSpacing.w*probeScale(probe));
}
const PROBE_FRESH=0x80000000u;const PROBE_FAST=0x40000000u;const PROBE_INDEX=0x3fffffffu;
// meta.zw: relocation offset in probe spacings from the lattice point, f16 xyz.
fn probeOffset(state: vec4u, spacing: f32) -> vec3f { return vec3f(unpack2x16float(state.z),unpack2x16float(state.w).x)*spacing; }
fn farRadianceProbeField() -> bool { return (probeField.levels.w&2u)!=0u; }
// Screen Probe Gather's radiance cache traces from the lattice. A displaced
// slot saved by an older producer has history from a different origin.
fn restartProbePlacement(entry: u32, state: vec4u) -> bool {
 return (entry&PROBE_FRESH)!=0u || (farRadianceProbeField() && any(probeOffset(state,1.0)!=vec3f(0)));
}

fn worldSceneExpected()->vec4u{return frame.expectedSource;}


fn decodeCardNormal(p: vec2f) -> vec3f {
 var n = vec3f(p,1.0-abs(p.x)-abs(p.y));
 if(n.z<0.0){n=vec3f((vec2f(1)-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return normalize(n);
}
fn cardGeoAligned(frame: vec4f, hitNormal: vec3f) -> bool {
 return dot(decodeCardNormal(frame.zw),hitNormal)>=0.5;
}
struct Card { origin: vec4f, u: vec4f, v: vec4f, n: vec4f, ids: vec4u }
struct Lookup { state: vec4u, albedoRoughness: vec4f, normalDepth: vec4f, emissionMetallic: vec4f, f0: vec4f, texels: vec4u, weights: vec4f }
struct CardTexelLookup { state: vec4u, texels: vec4u, weights: vec4f }

fn firstOwnerCardRank(instanceId: u32, count: u32) -> u32 {
 var lo=0u;var hi=count;
 while(lo<hi){
  let mid=lo+(hi-lo)/2u;let head=cards[mid].ids.z;
  if(head==0u){hi=mid;continue;}
  if(head>count){return 0xffffffffu;}
  if(cards[head-1u].ids.x<instanceId){lo=mid+1u;}else{hi=mid;}
 }
 if(lo>=count){return 0xffffffffu;}
 let head=cards[lo].ids.z;
 if(head==0u||head>count){return 0xffffffffu;}
 return select(0xffffffffu,lo,cards[head-1u].ids.x==instanceId&&instanceId!=0xffffffffu);
}
fn firstOwnerCard(instanceId: u32, count: u32) -> u32 {
 let rank=firstOwnerCardRank(instanceId,count);
 return select(cards[rank].ids.z,0u,rank==0xffffffffu);
}

// Evaluate one candidate Card tile against a surface point; depth-box culling
// skips texture loads whenever the projected depth falls outside [0, 1] +- tol.
fn evalCardCandidate(
 i: u32, card: Card, position: vec3f, hitNormal: vec3f, projectionMargin: f32,
 queryStatus: u32, resolution: u32, atlasWidth: u32, tilesPerRow: u32, maxLocal: vec2u,
 best: ptr<function, f32>, out: ptr<function, CardTexelLookup>,
) {
 if(card.ids.y!=1u){(*out).state.x=3u;return;}
 let alignment=dot(hitNormal,card.n.xyz);if(alignment<0.5||alignment<*best){return;}
 let rel=position-card.origin.xyz;
 let depth=-dot(rel,card.n.xyz)/card.n.w;
 let pixelRadius=0.5*length(vec2f(card.u.w,card.v.w))/f32(resolution);
 let tolerance=projectionMargin+pixelRadius+card.n.w/1024.0;
 let depthMargin=tolerance/max(card.n.w,1e-8);
 if(depth<-depthMargin||depth>1.0+depthMargin){return;}
 let uv=vec2f(dot(rel,card.u.xyz)/card.u.w,dot(rel,card.v.xyz)/card.v.w);
 if(any(uv<vec2f(0))||any(uv>vec2f(1))){
  let edge=clamp(uv,vec2f(0),vec2f(1));
  if(length((uv-edge)*vec2f(card.u.w,card.v.w))>projectionMargin){return;}
 }
 let xy=clamp(uv*f32(resolution)-vec2f(0.5),vec2f(0),vec2f(f32(resolution-1u)));
 let base=vec2u(floor(xy));let fraction=fract(xy);let invFrac=vec2f(1)-fraction;
 let tile=vec2u(i%tilesPerRow,i/tilesPerRow)*resolution;
 var tx0=0xffffffffu;var tx1=0xffffffffu;var tx2=0xffffffffu;var tx3=0xffffffffu;
 var tw0=0.0;var tw1=0.0;var tw2=0.0;var tw3=0.0;
 var n=vec3f(0);var error=0.0;
 {
  let weight=invFrac.x*invFrac.y;
  if(weight>0.0){
   let pixel=vec2i(tile+min(base,maxLocal));
   let material=textureLoad(f0,pixel,0);
   if((u32(material.w)&3u)==1u){
    let frame=textureLoad(normal,pixel,0);
    if(cardGeoAligned(frame,hitNormal)){
     let sampleDepth=textureLoad(cardDepth,pixel,0);let delta=abs(depth-sampleDepth)*card.n.w;
     if(delta<=tolerance){
      tx0=u32(pixel.y)*atlasWidth+u32(pixel.x);tw0=weight;
      n+=decodeCardNormal(frame.xy)*weight;error+=delta*weight;
     }
    }
   }
  }
 }
 {
  let weight=fraction.x*invFrac.y;
  if(weight>0.0){
   let pixel=vec2i(tile+min(base+vec2u(1u,0u),maxLocal));
   let material=textureLoad(f0,pixel,0);
   if((u32(material.w)&3u)==1u){
    let frame=textureLoad(normal,pixel,0);
    if(cardGeoAligned(frame,hitNormal)){
     let sampleDepth=textureLoad(cardDepth,pixel,0);let delta=abs(depth-sampleDepth)*card.n.w;
     if(delta<=tolerance){
      tx1=u32(pixel.y)*atlasWidth+u32(pixel.x);tw1=weight;
      n+=decodeCardNormal(frame.xy)*weight;error+=delta*weight;
     }
    }
   }
  }
 }
 {
  let weight=invFrac.x*fraction.y;
  if(weight>0.0){
   let pixel=vec2i(tile+min(base+vec2u(0u,1u),maxLocal));
   let material=textureLoad(f0,pixel,0);
   if((u32(material.w)&3u)==1u){
    let frame=textureLoad(normal,pixel,0);
    if(cardGeoAligned(frame,hitNormal)){
     let sampleDepth=textureLoad(cardDepth,pixel,0);let delta=abs(depth-sampleDepth)*card.n.w;
     if(delta<=tolerance){
      tx2=u32(pixel.y)*atlasWidth+u32(pixel.x);tw2=weight;
      n+=decodeCardNormal(frame.xy)*weight;error+=delta*weight;
     }
    }
   }
  }
 }
 {
  let weight=fraction.x*fraction.y;
  if(weight>0.0){
   let pixel=vec2i(tile+min(base+vec2u(1u,1u),maxLocal));
   let material=textureLoad(f0,pixel,0);
   if((u32(material.w)&3u)==1u){
    let frame=textureLoad(normal,pixel,0);
    if(cardGeoAligned(frame,hitNormal)){
     let sampleDepth=textureLoad(cardDepth,pixel,0);let delta=abs(depth-sampleDepth)*card.n.w;
     if(delta<=tolerance){
      tx3=u32(pixel.y)*atlasWidth+u32(pixel.x);tw3=weight;
      n+=decodeCardNormal(frame.xy)*weight;error+=delta*weight;
     }
    }
   }
  }
 }
 let support=tw0+tw1+tw2+tw3;if(support<=0.0||length(n)<1e-10){return;}
 let score=alignment-error/support/max(tolerance,1e-8)*0.1;
 if(score>*best||(score==*best&&i<(*out).state.z)){
  *best=score;
  *out=CardTexelLookup(vec4u(1u,queryStatus,i,card.ids.x),vec4u(tx0,tx1,tx2,tx3),vec4f(tw0,tw1,tw2,tw3)/support);
 }
}
// Radiance-only card lookup: uses the self-validating trailing per-owner BVH
// when present, falling back to the physical owner linked list otherwise.
fn lookupCardTexels(position: vec3f, hitNormal: vec3f, instanceId: u32, projectionMargin: f32, queryStatus: u32, cardCount: u32, resolution: u32) -> CardTexelLookup {
 var out=CardTexelLookup(vec4u(2u,queryStatus,0xffffffffu,instanceId),vec4u(0xffffffffu),vec4f(0));
 var best=-1.0;
 let totalSlots=arrayLength(&cards);
 let count=min(cardCount,totalSlots);
 let atlasWidth=textureDimensions(f0).x;
 if((atlasWidth|textureDimensions(albedo).x|textureDimensions(emission).x)==0u){return out;}
 let tilesPerRow=atlasWidth/resolution;
 let maxLocal=vec2u(resolution-1u);
 let rank=firstOwnerCardRank(instanceId,count);
 if(rank==0xffffffffu){return out;}
 if(totalSlots>=5u&&((totalSlots-1u)&3u)==0u){
  let cap=(totalSlots-1u)>>2u;
  let trailer=cards[totalSlots-1u].ids;
  if(trailer.x==1128420936u&&trailer.y==cap&&trailer.w==count){
   let ownerEntry=cards[cap+rank].ids;
   if(ownerEntry.x>=cap*2u&&ownerEntry.x<totalSlots-1u){
    var stack:array<u32,16>;
    var sp=1u;
    stack[0]=ownerEntry.x;
    let invRes=1.0/f32(resolution);
    while(sp>0u){
     sp-=1u;
     let node=cards[stack[sp]];
     let pad=projectionMargin+node.origin.w*invRes+node.u.w;
     if(any(position<node.origin.xyz-vec3f(pad))||any(position>node.u.xyz+vec3f(pad))){continue;}
     let maxAlign=max(hitNormal.x*node.v.x,hitNormal.x*node.n.x)
      +max(hitNormal.y*node.v.y,hitNormal.y*node.n.y)
      +max(hitNormal.z*node.v.z,hitNormal.z*node.n.z);
     if(maxAlign<0.5||maxAlign<best){continue;}
     if(node.ids.w!=0u){
      let c0=node.ids.y;
      if(c0<count){evalCardCandidate(c0,cards[c0],position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);}
      let c1=u32(node.n.w);
      if(node.ids.w>=2u&&c1<count){evalCardCandidate(c1,cards[c1],position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);}
     }else if(sp+2u<=16u){
      stack[sp]=u32(node.n.w);sp+=1u;
      stack[sp]=node.ids.y;sp+=1u;
     }
    }
    if(ownerEntry.y!=0u&&(out.state.x==2u||(out.state.x==1u&&ownerEntry.y>out.state.z+1u))){out.state.x=3u;}
    return out;
   }
  }
 }
 var cursor=cards[rank].ids.z;var previous=0u;
 while(cursor!=0u){
  let i=cursor-1u;if(i>=count||cursor<=previous){break;}previous=cursor;
  let card=cards[i];cursor=card.ids.w;if(card.ids.x!=instanceId){break;}
  evalCardCandidate(i,card,position,hitNormal,projectionMargin,queryStatus,resolution,atlasWidth,tilesPerRow,maxLocal,&best,&out);
 }
 return out;
}
fn lookupCardPoint(position: vec3f, hitNormal: vec3f, instanceId: u32, projectionMargin: f32, queryStatus: u32, cardCount: u32, resolution: u32) -> Lookup {
 let tex=lookupCardTexels(position,hitNormal,instanceId,projectionMargin,queryStatus,cardCount,resolution);
 var out=Lookup(tex.state,vec4f(0),vec4f(0),vec4f(0),vec4f(0),tex.texels,tex.weights);
 if(tex.state.x!=1u){return out;}
 let atlasWidth=textureDimensions(f0).x;
 var a=vec4f(0);var e=vec4f(0);var specular=vec3f(0);var n=vec3f(0);var z=0.0;var materialFlags=0u;var materialWeight=-1.0;
 if(tex.weights.x>0.0&&tex.texels.x!=0xffffffffu){
  let pixel=vec2i(i32(tex.texels.x%atlasWidth),i32(tex.texels.x/atlasWidth));
  let w=tex.weights.x;let material=textureLoad(f0,pixel,0);let frame=textureLoad(normal,pixel,0);
  if(w>materialWeight){materialFlags=u32(material.w);materialWeight=w;}
  a+=textureLoad(albedo,pixel,0)*w;e+=textureLoad(emission,pixel,0)*w;specular+=material.xyz*w;
  n+=decodeCardNormal(frame.xy)*w;z+=textureLoad(cardDepth,pixel,0)*w;
 }
 if(tex.weights.y>0.0&&tex.texels.y!=0xffffffffu){
  let pixel=vec2i(i32(tex.texels.y%atlasWidth),i32(tex.texels.y/atlasWidth));
  let w=tex.weights.y;let material=textureLoad(f0,pixel,0);let frame=textureLoad(normal,pixel,0);
  if(w>materialWeight){materialFlags=u32(material.w);materialWeight=w;}
  a+=textureLoad(albedo,pixel,0)*w;e+=textureLoad(emission,pixel,0)*w;specular+=material.xyz*w;
  n+=decodeCardNormal(frame.xy)*w;z+=textureLoad(cardDepth,pixel,0)*w;
 }
 if(tex.weights.z>0.0&&tex.texels.z!=0xffffffffu){
  let pixel=vec2i(i32(tex.texels.z%atlasWidth),i32(tex.texels.z/atlasWidth));
  let w=tex.weights.z;let material=textureLoad(f0,pixel,0);let frame=textureLoad(normal,pixel,0);
  if(w>materialWeight){materialFlags=u32(material.w);materialWeight=w;}
  a+=textureLoad(albedo,pixel,0)*w;e+=textureLoad(emission,pixel,0)*w;specular+=material.xyz*w;
  n+=decodeCardNormal(frame.xy)*w;z+=textureLoad(cardDepth,pixel,0)*w;
 }
 if(tex.weights.w>0.0&&tex.texels.w!=0xffffffffu){
  let pixel=vec2i(i32(tex.texels.w%atlasWidth),i32(tex.texels.w/atlasWidth));
  let w=tex.weights.w;let material=textureLoad(f0,pixel,0);let frame=textureLoad(normal,pixel,0);
  if(w>materialWeight){materialFlags=u32(material.w);materialWeight=w;}
  a+=textureLoad(albedo,pixel,0)*w;e+=textureLoad(emission,pixel,0)*w;specular+=material.xyz*w;
  n+=decodeCardNormal(frame.xy)*w;z+=textureLoad(cardDepth,pixel,0)*w;
 }
 out.albedoRoughness=a;out.normalDepth=vec4f(normalize(n),z);out.emissionMetallic=e;out.f0=vec4f(specular,f32(materialFlags));
 return out;
}

// A Global SDF gradient blends nearby faces. Only an exact triangle normal
// can decide facing before the supported Card geometric sample is available.
fn worldHitBackface(hit: Hit, ray: Ray) -> bool {
 if((hit.state.y&0x80000000u)!=0u){return (hit.state.y&3u)==0u;}
 return WORLD_HIT_NORMAL_EXACT && dot(ray.direction,hit.normal.xyz)>0.0;
}
fn worldCardRadiance(hit: Hit, projectionMargin: f32, pointSample: bool, ray: Ray) -> vec4f {
 let candidates=worldHitCandidates(hit);
 if(candidates.state.y!=0u){return vec4f(0);}
 var admitted=0u;
 for(var k=0u;k<candidates.state.x;k++){
  if((hit.state.y&0xc0000000u)==0u && !worldCandidateOnRay(candidates.ids[k],ray)){continue;}
  admitted|=1u<<k;
  // Approximate DF geometry keeps its uncertainty at the Card projection seam;
  // it never borrows the exact-triangle facing or primitive qualification.
  let margin=select(projectionMargin,max(projectionMargin,hit.metrics.y),(hit.state.y&0x20000000u)!=0u);
  let lookup=lookupCardTexels(hit.position.xyz,hit.normal.xyz,candidates.ids[k],margin,hit.state.x,settings.x,settings.y);
  if(lookup.state.x!=1u){continue;}
  var nearestTexel=lookup.texels.x;var nearestW=select(-1.0,lookup.weights.x,lookup.texels.x!=0xffffffffu);
  if(lookup.texels.y!=0xffffffffu&&lookup.weights.y>nearestW){nearestTexel=lookup.texels.y;nearestW=lookup.weights.y;}
  if(lookup.texels.z!=0xffffffffu&&lookup.weights.z>nearestW){nearestTexel=lookup.texels.z;nearestW=lookup.weights.z;}
  if(lookup.texels.w!=0xffffffffu&&lookup.weights.w>nearestW){nearestTexel=lookup.texels.w;nearestW=lookup.weights.w;}
  if(!WORLD_HIT_NORMAL_EXACT && (hit.state.y&0x80000000u)==0u){
   let width=textureDimensions(normal).x;
   let pixel=vec2i(i32(nearestTexel%width),i32(nearestTexel/width));
   let geometric=decodeCardNormal(textureLoad(normal,pixel,0).zw);
   if(dot(ray.direction,geometric)>0.0){return vec4f(0,0,0,2.0);}
  }
  var radiance=vec3f(0);
  if(pointSample){
   let value=cardLit[nearestTexel];
   if(!(value.w>0.0)){return vec4f(0,0,0,-1);}
   radiance=value.xyz;
  }else{
   if(lookup.texels.x!=0xffffffffu&&lookup.weights.x>0.0){let v=cardLit[lookup.texels.x];if(!(v.w>0.0)){return vec4f(0,0,0,-1);}radiance+=v.xyz*lookup.weights.x;}
   if(lookup.texels.y!=0xffffffffu&&lookup.weights.y>0.0){let v=cardLit[lookup.texels.y];if(!(v.w>0.0)){return vec4f(0,0,0,-1);}radiance+=v.xyz*lookup.weights.y;}
   if(lookup.texels.z!=0xffffffffu&&lookup.weights.z>0.0){let v=cardLit[lookup.texels.z];if(!(v.w>0.0)){return vec4f(0,0,0,-1);}radiance+=v.xyz*lookup.weights.z;}
   if(lookup.texels.w!=0xffffffffu&&lookup.weights.w>0.0){let v=cardLit[lookup.texels.w];if(!(v.w>0.0)){return vec4f(0,0,0,-1);}radiance+=v.xyz*lookup.weights.w;}
  }
  return vec4f(radiance,1.0);
 }
 if(admitted==0u){return vec4f(0);}
 if(settings.z!=0u){
  let count=min(settings.x,arrayLength(&cards));
  for(var k=0u;k<candidates.state.x;k++){
   if((admitted&(1u<<k))==0u){continue;}
   var cursor=firstOwnerCard(candidates.ids[k],count);var previous=0u;
   while(cursor!=0u){
    let c=cursor-1u;if(c>=count||cursor<=previous){break;}previous=cursor;
    let card=cards[c];cursor=card.ids.w;if(card.ids.x!=candidates.ids[k]){break;}
    if(card.ids.y==1u){return vec4f(0);}
   }
  }
  return vec4f(0,0,0,-1);
 }
 return vec4f(0);
}


fn probeEscape(p: vec3f) -> vec3f { return vec3f(0); }
fn probeSurface(p: vec3f) -> vec4f { return vec4f(0); }
fn probeVoxel() -> f32 { return 0.0; }
fn hash(x: u32) -> u32 { var v=x*747796405u+2891336453u; v=((v>>((v>>28u)+4u))^v)*277803737u; return (v>>22u)^v; }
// Digital shifts decorrelate the height and azimuth phases across probe updates.
fn rayCellSample(updates: u32, seed: u32) -> vec2f {
 var second=updates;
 second ^= (second >> 1u) & 0x55555555u;
 second ^= (second >> 2u) & 0x33333333u;
 second ^= (second >> 4u) & 0x0f0f0f0fu;
 second ^= (second >> 8u) & 0x00ff00ffu;
 second ^= (second >> 16u) & 0x0000ffffu;
 let bits=vec2u(reverseBits(updates)^seed,reverseBits(second)^hash(seed^0x9e3779b9u));
 return vec2f(bits>>vec2u(8u))*(1.0/16777216.0);
}
fn rotation(probe: u32) -> mat3x3f {
 let sample=vec3f(f32(hash(probe)>>8u),f32(hash(probe^0x9e3779b9u)>>8u),f32(hash(probe^0x85ebca6bu)>>8u))/16777216.0;
 let a=sample.x*6.28318530718;let b=sample.y*6.28318530718;let c=sample.z;
 let r=mat3x3f(vec3f(cos(a),sin(a),0),vec3f(-sin(a),cos(a),0),vec3f(0,0,1));
 let v=vec3f(cos(b)*sqrt(c),sin(b)*sqrt(c),sqrt(1.0-c));
 let h=mat3x3f(vec3f(1,0,0)-2.0*v*v.x,vec3f(0,1,0)-2.0*v*v.y,vec3f(0,0,1)-2.0*v*v.z);
 return (h*r)*-1.0;
}
fn probeDirection(probe: u32, updates: u32, ray: u32, rays: u32) -> vec3f {
 // A spherical Fibonacci lattice spans the entire sphere at every ray budget.
 // Each ray owns an equal-area height interval. The irrational turn avoids
 // aligned meridians and the probe rotation decorrelates adjacent origins.
 // Adjacent SIMD lanes visit nearby longitudes within each height band.
 // Consecutive Fibonacci numbers are coprime, so the permutation covers
 // exactly the same samples. A partial final band retains its natural order.
 let width=select(8u,55u,rays>=128u);let stride=select(5u,34u,rays>=128u);
 let base=ray-ray%width;
 let index=select(ray,base+((ray-base)*stride)%width,base+width<=rays);
 // At one ray per directional texel or less, neighboring probes must
 // decorrelate their sparse updates. Denser lattices retain the ordered Sobol
 // sequence so short temporal windows balance the angular integral.
 let temporalStride=select(1u,hash(probe^0x9e3779b9u)|1u,rays<=64u);
 let phase=rayCellSample(updates*temporalStride,hash(probe));
 let z=1.0-2.0*(f32(index)+phase.x)/f32(rays);
 let phi=6.28318530718*fract(f32(index)*0.61803398875+phase.y);
 let radius=sqrt(max(0.0,1.0-z*z));
 return normalize(rotation(probe)*vec3f(radius*cos(phi),radius*sin(phi),z));
}
fn farProbeDirection(ray: u32, rays: u32) -> vec3f {
 // Keep the far domain's angular strata attached to its octahedral cache.
 // Equal-area UV rows admit every configured ray, including non-square counts.
 let rows=max(1u,u32(sqrt(f32(rays))));let count=rays/rows;let extra=rays%rows;
 var first=0u;var columns=count;
 for(var row=0u;row<rows;row++){
  columns=count+u32(row<extra);if(ray<first+columns){break;}first+=columns;
 }
 // Radiance cache traces texel centers so an unchanged source repeats its sample.
 let uv=vec2f((f32(ray-first)+0.5)/f32(columns),
  (f32(first)+0.5*f32(columns))/f32(rays));
 let p=uv*2.0-vec2f(1.0);
 let z=1.0-abs(p.x)-abs(p.y);
 let folded=(vec2f(1.0)-abs(p.yx))*select(vec2f(-1.0),vec2f(1.0),p>=vec2f(0.0));
 return normalize(vec3f(select(p,folded,z<0.0),z));
}
fn traceProbeDirection(probe: u32, updates: u32, ray: u32, rays: u32, far: bool) -> vec3f {
 if(far){return farProbeDirection(ray,rays);}
 return probeDirection(probe,updates,ray,rays);
}
@compute @workgroup_size(64) fn traceProbes(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 let rays=frame.schedule.z;let i=linearId(gid,groups);
 if(i>=frame.schedule.y*rays){return;}
 let placed=probeOrigins[i/rays];let probe=placed.probe;
 // Stable probe identity decorrelates neighbours without tying samples to view cadence.
 let far=farRadianceProbeField();
 // A far trace interval denotes the Screen Probe cache. Its companion
 // near cache repeats its directional samples when lighting is unchanged.
 let traceUpdate=select(placed.updates,0u,bitcast<f32>(probeField.window[0].w)>0.0);
 let direction=traceProbeDirection(probe,traceUpdate,i%rays,rays,far);
 let origin=placed.position;
 let clampDistance=frame.trace.z*probeScale(probe);
 let tMin=select(0.0,bitcast<f32>(probeField.window[0].w)*probeScale(probe),far);
 if(far&&tMin>=frame.trace.x){
  probeRays[i]=ProbeRay(vec4f(0,0,0,clampDistance),vec4f(direction,3.0));
  return;
 }
 var tracedRay=Ray(origin,tMin,direction,frame.trace.x,vec4u(1u,0u,0u,0u));
 var hit: Hit;
 var liftAlong=0.0;
 var retraced=false;
 // A single call site keeps software GPU compilers from duplicating the SDF marcher.
 loop {
  hit=traceWorld(tracedRay,frame.query.x,bitcast<f32>(frame.query.y));
  if(far||retraced){break;}
  // A start closer than one SDF voxel can step through a sub-voxel wall.
  // When the first trace runs past it, retry from one voxel off the surface.
  let surface=probeSurface(origin);let cosine=dot(surface.xyz,direction);
  let voxel=probeVoxel();let expected=(voxel-surface.w)/max(-cosine,1e-4)+voxel;
  let needsRetrace=cosine<0.0&&surface.w>0.0&&(hit.state.x!=1u||hit.metrics.x>expected);
  if(!needsRetrace){break;}
  liftAlong=surface.w*cosine;
  tracedRay.origin=origin+surface.xyz*surface.w;
  retraced=true;
 }
 var out=ProbeRay(vec4f(0,0,0,clampDistance),vec4f(direction,3.0));
 let status=hit.state.x;
 if(status==0u){
  out.radianceDistance=vec4f(frame.environment.xyz,clampDistance);out.directionStatus.w=0.0;
 } else if(status==2u){
  out.radianceDistance=vec4f(probeEscape(origin),0.0);out.directionStatus.w=2.0;
 } else if(status==1u&&worldHitBackface(hit,tracedRay)){
  out.radianceDistance=vec4f(0,0,0,clamp(hit.metrics.x+liftAlong,0.0,clampDistance));out.directionStatus.w=2.0;
 } else if(status==1u){
   let card=worldCardRadiance(hit,frame.trace.w,!far,tracedRay);
   out.radianceDistance=vec4f(max(card.xyz,vec3f(0)),clamp(hit.metrics.x+liftAlong,0.0,clampDistance));
   out.directionStatus.w=select(4.0,1.0,card.w==1.0);
   if(card.w==2.0){out.directionStatus.w=2.0;}
 }
 probeRays[i]=out;
}
