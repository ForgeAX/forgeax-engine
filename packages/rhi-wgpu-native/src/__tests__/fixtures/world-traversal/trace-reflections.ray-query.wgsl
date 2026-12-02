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
   if(candidate.geometry_index==0u && worldRayQueryOpaque(candidate.instance_custom_data,candidate.primitive_index)){
    rayQueryConfirmIntersection(&query);
    if(opaqueOccluderIsEnough){rayQueryTerminate(&query);}
   }else{
    sawUnknown=true;
    minUnknownT=min(minUnknownT,candidate.t);
   }
  }
 }
 let c=rayQueryGetCommittedIntersection(&query);
 result.state.z=steps;
 // A shadow needs existence, not the closest hit. A qualified opaque hit
 // already proves zero visibility, even if a nearer MASK candidate is unknown.
 if(!allOpaque && !(opaqueOccluderIsEnough && c.kind==RAY_QUERY_INTERSECTION_TRIANGLE)){
  // Query 1 visited every non-opaque candidate strictly nearer than any
  // committed opaque hit (and every candidate in [tMin, tMax] on a miss).
  // Only an exact closest-hit tie at c.t can be culled after confirming c.t.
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
  }else{
   let tieMin=select(first,max(first,bitcast<f32>(bitcast<u32>(c.t)-1u)),c.t>0.0);
   let tieMax=bitcast<f32>(bitcast<u32>(c.t)+1u);
   var unresolved: ray_query;
   rayQueryInitialize(&unresolved,tlas,RayDesc(0u,ray.mask.x&0xffu,tieMin,tieMax,ray.origin,ray.direction));
   loop {
    if(steps>=maxSteps){result.state.x=4u;return result;}
    steps++;
    if(!rayQueryProceed(&unresolved)){break;}
    let candidate=rayQueryGetCandidateIntersection(&unresolved);
    if(candidate.kind==RAY_QUERY_INTERSECTION_TRIANGLE && candidate.t>=ray.tMin && candidate.t<=c.t && (candidate.geometry_index!=0u || !worldRayQueryOpaque(candidate.instance_custom_data,candidate.primitive_index))){
     result.state.x=4u;
     result.metrics.x=candidate.t;
     return result;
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
struct ReflectionRay { originWeight: vec4f, directionDistance: vec4f, fallback: vec4f }
@group(0) @binding(7) var<storage,read_write> reflectionRays: array<ReflectionRay>;
@group(0) @binding(8) var<storage,read_write> reflectionSignal: array<vec4f>;
@group(0) @binding(16) var<storage,read> reflectionLists: array<u32>;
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

fn firstOwnerCard(instanceId: u32, count: u32) -> u32 {
 var lo=0u;var hi=count;
 while(lo<hi){
  let mid=lo+(hi-lo)/2u;let head=cards[mid].ids.z;
  if(head==0u){hi=mid;continue;}
  if(head>count){return 0u;}
  if(cards[head-1u].ids.x<instanceId){lo=mid+1u;}else{hi=mid;}
 }
 if(lo>=count){return 0u;}
 let head=cards[lo].ids.z;
 if(head==0u||head>count){return 0u;}
 return select(0u,head,cards[head-1u].ids.x==instanceId&&instanceId!=0xffffffffu);
}

// Radiance-only card lookup: single owner-index walk & bilinear tap selection,
// skipping albedo + emission textureLoads when callers only need atlas texels.
fn lookupCardTexels(position: vec3f, hitNormal: vec3f, instanceId: u32, projectionMargin: f32, queryStatus: u32, cardCount: u32, resolution: u32) -> CardTexelLookup {
 var out=CardTexelLookup(vec4u(2u,queryStatus,0xffffffffu,instanceId),vec4u(0xffffffffu),vec4f(0));
 var best=-1.0;
 let count=min(cardCount,arrayLength(&cards));
 let atlasWidth=textureDimensions(f0).x;
 if((atlasWidth|textureDimensions(albedo).x|textureDimensions(emission).x)==0u){return out;}
 let tilesPerRow=atlasWidth/resolution;
 let maxLocal=vec2u(resolution-1u);
 var cursor=firstOwnerCard(instanceId,count);var previous=0u;
 while(cursor!=0u){
  let i=cursor-1u;if(i>=count||cursor<=previous){break;}previous=cursor;
  let card=cards[i];cursor=card.ids.w;if(card.ids.x!=instanceId){break;}
  if(card.ids.y!=1u){out.state.x=3u;continue;}
  let alignment=dot(hitNormal,card.n.xyz);if(alignment<0.5){continue;}
  let rel=position-card.origin.xyz;let uv=vec2f(dot(rel,card.u.xyz)/card.u.w,dot(rel,card.v.xyz)/card.v.w);
  // The caller owns the world-space projection margin and its approximation.
  // Preserve depth/orientation tests when admitting a point outside the silhouette.
  // Interior points have exact zero edge distance. Keep that decision separate
  // from GPU distance arithmetic, especially for zero-allowance visibility hits.
  if(any(uv<vec2f(0))||any(uv>vec2f(1))){
   let edge=clamp(uv,vec2f(0),vec2f(1));
   if(length((uv-edge)*vec2f(card.u.w,card.v.w))>projectionMargin){continue;}
  }
  let depth=-dot(rel,card.n.xyz)/card.n.w;
  let pixelRadius=0.5*length(vec2f(card.u.w,card.v.w))/f32(resolution);
  let tolerance=projectionMargin+pixelRadius+card.n.w/1024.0;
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
  let support=tw0+tw1+tw2+tw3;if(support<=0.0||length(n)<1e-10){continue;}
  let score=alignment-error/support/max(tolerance,1e-8)*0.1;
  if(score>best){best=score;out=CardTexelLookup(vec4u(1u,queryStatus,i,instanceId),vec4u(tx0,tx1,tx2,tx3),vec4f(tw0,tw1,tw2,tw3)/support);}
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


struct Light { positionKind: vec4f, radiance: vec4f, directionRange: vec4f, cone: vec4f }
@group(0) @binding(17) var<uniform> lights: array<Light,32>;
@group(0) @binding(18) var<storage,read> cardDirect: array<vec4f>;
const HIT_INV_PI = 0.318309886183790671538;
fn hitDistanceAttenuation(dSq: f32, invRangeSq: f32, decay: f32) -> f32 {
 let safe=max(dSq,1e-4);
 let w=clamp(1.0-(safe*invRangeSq)*(safe*invRangeSq),0.0,1.0);
 if(decay==2.0){return w*w/safe;}
 if(decay==0.0){return w*w;}
 let ld=log2(safe);
 if(ld<0.0&&decay>=2.0*log2(1e-4)/ld){return w*w/1e-4;}
 if(ld>0.0&&decay>=254.0/ld){return 0.0;}
 return w*w/max(pow(safe,0.5*decay),1e-4);
}
fn hitSpotAttenuation(light: Light, pos: vec3f) -> f32 {
 let toL=light.positionKind.xyz-pos;let dSq=dot(toL,toL);
 let enc=bitcast<u32>(light.radiance.w);let decay=select(bitcast<f32>(enc),2.0,enc==0u);
 let dist=hitDistanceAttenuation(dSq,light.directionRange.w,decay);
 let dir=normalize(select(vec3f(0,0,-1),toL,dSq>1e-4));
 let c=dot(dir,-normalize(light.directionRange.xyz));
 let cone=select(smoothstep(light.cone.y,light.cone.x,c),step(light.cone.y,c),light.cone.x<=light.cone.y);
 return dist*cone;
}
// UE 5.8 LumenReflections Hit Lighting: evaluate direct analytic lights with
// 1-hit hardware visibility at the exact HWRT hit point for crisp glossy hits,
// combining with the Surface Cache indirect bounce (cardLit - cardDirect) plus
// emission. Single call site avoids duplicating lookupCardPoint registers.
fn worldReflectionHitRadiance(hit: Hit, projectionMargin: f32, ray: Ray, hitLight: bool) -> vec4f {
 let candidates=worldHitCandidates(hit);
 if(candidates.state.y!=0u||candidates.state.x==0u){return vec4f(0);}
 let lookup=lookupCardTexels(hit.position.xyz,hit.normal.xyz,candidates.ids.x,projectionMargin,hit.state.x,settings.x,settings.y);
 if(lookup.state.x!=1u){return vec4f(0,0,0,select(0.0,-1.0,settings.z!=0u));}
 var litVal=vec3f(0);var directVal=vec3f(0);var directOk=true;
 var nearestTexel=lookup.texels.x;var nearestW=select(-1.0,lookup.weights.x,lookup.texels.x!=0xffffffffu);
 if(lookup.texels.x!=0xffffffffu&&lookup.weights.x>0.0){
  let lv=cardLit[lookup.texels.x];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
  litVal+=lv.xyz*lookup.weights.x;
  if(hitLight){let dv=cardDirect[lookup.texels.x];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.x;}else{directOk=false;}}
 }
 if(lookup.texels.y!=0xffffffffu){
  if(lookup.weights.y>nearestW){nearestTexel=lookup.texels.y;nearestW=lookup.weights.y;}
  if(lookup.weights.y>0.0){
   let lv=cardLit[lookup.texels.y];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
   litVal+=lv.xyz*lookup.weights.y;
   if(hitLight){let dv=cardDirect[lookup.texels.y];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.y;}else{directOk=false;}}
  }
 }
 if(lookup.texels.z!=0xffffffffu){
  if(lookup.weights.z>nearestW){nearestTexel=lookup.texels.z;nearestW=lookup.weights.z;}
  if(lookup.weights.z>0.0){
   let lv=cardLit[lookup.texels.z];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
   litVal+=lv.xyz*lookup.weights.z;
   if(hitLight){let dv=cardDirect[lookup.texels.z];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.z;}else{directOk=false;}}
  }
 }
 if(lookup.texels.w!=0xffffffffu){
  if(lookup.weights.w>nearestW){nearestTexel=lookup.texels.w;nearestW=lookup.weights.w;}
  if(lookup.weights.w>0.0){
   let lv=cardLit[lookup.texels.w];if(!(lv.w>0.0)){return vec4f(0,0,0,-1);}
   litVal+=lv.xyz*lookup.weights.w;
   if(hitLight){let dv=cardDirect[lookup.texels.w];if(dv.w>0.0){directVal+=dv.xyz*lookup.weights.w;}else{directOk=false;}}
  }
 }
 if(!hitLight||!directOk||frame.cards.w==0u){return vec4f(litVal,1.0);}
 let texel=nearestTexel;let width=textureDimensions(albedo).x;
 let pixel=vec2i(i32(texel%width),i32(texel/width));
 let authoredAlbedo=textureLoad(albedo,pixel,0);
 let authoredEmission=textureLoad(emission,pixel,0);
 let material=textureLoad(f0,pixel,0);
 let cardShading=decodeCardNormal(textureLoad(normal,pixel,0).xy);
 let shading=select(hit.normal.xyz,cardShading,dot(cardShading,hit.normal.xyz)>0.2);
 let rho=authoredAlbedo.xyz*(1.0-authoredEmission.w)+0.45*material.xyz;
 let origin=worldSurfaceOrigin(hit.position.xyz,hit.normal.xyz,frame.trace.y);
 let bias=length(origin-hit.position.xyz);
 var directIrr=vec3f(0);var complete=true;
 for(var l=0u;l<frame.cards.w;l++){
  let light=lights[l];let kind=u32(light.positionKind.w);
  if(kind==0u||all(light.radiance.xyz==vec3f(0))){continue;}
  var incoming=normalize(-light.directionRange.xyz);var tMax=frame.trace.x;var scale=1.0;
  if(kind>=2u){
   let delta=light.positionKind.xyz-hit.position.xyz;let d=length(delta);
   if(light.directionRange.w>0.0&&d*d*light.directionRange.w>=1.0){continue;}
   incoming=delta/max(d,1e-8);tMax=d-bias;
   if(kind==3u){
    if(dot(-incoming,normalize(light.directionRange.xyz))<light.cone.y){continue;}
    scale=hitSpotAttenuation(light,hit.position.xyz);
   }else{
    scale=hitDistanceAttenuation(d*d,light.directionRange.w,light.radiance.w);
   }
  }
  let ndl=dot(shading,incoming);
  if(dot(hit.normal.xyz,incoming)<=0.0||ndl<=0.0){continue;}
  if(tMax>0.0){
   let vis=traceWorldVisibility(Ray(origin,0.0,incoming,tMax,vec4u(1u,0u,0u,0u)),frame.query.x,bitcast<f32>(frame.query.y));
   if(vis.state.x==1u||vis.state.x==2u){continue;}
   if(vis.state.x!=0u){complete=false;break;}
  }
  directIrr+=light.radiance.xyz*(scale*ndl);
 }
 if(!complete){return vec4f(litVal,1.0);}
 let indirect=max(litVal-directVal,vec3f(0));
 return vec4f(rho*directIrr*HIT_INV_PI+authoredEmission.xyz+indirect,1.0);
}

@compute @workgroup_size(64) fn traceReflections(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
 let t=linearId(gid,groups);
 if(arrayLength(&reflectionLists)<5u){return;}
 let rayCount=reflectionLists[2u];let tileCap=reflectionLists[3u];
 if(t>=rayCount){return;}
 let listIdx=4u+2u*tileCap+1u+t;
 if(listIdx>=arrayLength(&reflectionLists)){return;}
 let i=reflectionLists[listIdx];
 if(i>=arrayLength(&reflectionSignal)||i>=arrayLength(&reflectionRays)){return;}
 let ray=reflectionRays[i];let weight=ray.originWeight.w;
 if(!(weight>0.0)){return;}
 let direction=ray.directionDistance.xyz;
 let queryRay=Ray(ray.originWeight.xyz,0.0,direction,ray.directionDistance.w,vec4u(1u,0u,0u,0u));
 let hit=traceWorld(queryRay,frame.query.x,bitcast<f32>(frame.query.y));
 let status=hit.state.x;
 var radiance=vec3f(0.0);
 var distance=0.0;
 var resolved=false;
 if(status==0u){
  radiance=frame.environment.xyz;distance=-1.0;resolved=true;
 } else if(status==1u){
  distance=max(hit.metrics.x,1e-4);
  if(!worldHitBackface(hit,queryRay)){
   let card=worldReflectionHitRadiance(hit,frame.trace.w,queryRay,weight>=0.85&&distance<10.0);
   if(card.w==1.0){radiance=card.xyz;resolved=true;}
  }
 }
 if(resolved){
  reflectionRays[i].fallback=vec4f(0.0,0.0,0.0,distance);
  let signal=reflectionSignal[i];
  reflectionSignal[i]=vec4f(signal.xyz+radiance*weight,signal.w);
 } else {
  reflectionRays[i].fallback=vec4f(1.0,0.0,0.0,distance);
 }
}
