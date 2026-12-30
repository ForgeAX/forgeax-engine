struct Settings { originSpacing: vec4f, dimensionsCount: vec4u, ranges: vec4f, source:vec4u }
struct GlobalVoxel { distance: f32, coverage: f32, status: u32, nearestInstance: u32 }
@group(0) @binding(0) var<storage,read> instances: array<RawInstance>;
@group(0) @binding(1) var<storage,read> fields: array<u32>;
@group(0) @binding(2) var<storage,read> bounds: array<vec4u>;
@group(0) @binding(3) var<uniform> settings: Settings;
@group(0) @binding(4) var<storage,read_write> voxels: array<GlobalVoxel>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dims=settings.dimensionsCount.xyz;
  let count=dims.x*dims.y*dims.z;
  // ranges.zw: optional edit box as exact f32 integers, x|y<<8|z<<16 (lo, extent).
  let boxExtent=u32(settings.ranges.w);var cell:vec3u;
  if(boxExtent==0u){
    if(gid.x>=count){return;}
    cell=vec3u(gid.x%dims.x,(gid.x/dims.x)%dims.y,gid.x/(dims.x*dims.y));
  }else{
    let boxLo=u32(settings.ranges.z);
    let e=vec3u(boxExtent&255u,(boxExtent>>8u)&255u,boxExtent>>16u);
    if(gid.x>=e.x*e.y*e.z){return;}
    cell=vec3u(boxLo&255u,(boxLo>>8u)&255u,boxLo>>16u)+vec3u(gid.x%e.x,(gid.x/e.x)%e.y,gid.x/(e.x*e.y));
    if(any(cell>=dims)){return;}
  }
  let index=cell.x+cell.y*dims.x+cell.z*dims.x*dims.y;
  if(!worldBoundsValid(settings.dimensionsCount.w)){
    voxels[index]=GlobalVoxel(0,0,GLOBAL_SDF_VOXEL_STATUS_MISSING_FIELD,0xffffffffu);return;
  }
  let world=settings.originSpacing.xyz+vec3f(cell)*settings.originSpacing.w;
  var distance=settings.ranges.x;var nearest=0xffffffffu;var missing=false;
  var oneSided=false;var twoSided=false;
  for(var i=0u;i<settings.dimensionsCount.w;i++){
    if(sdfInstanceMask(i)==0u){continue;}
    if(!sdfInstanceValid(i)){missing=true;continue;}
    let m=sdfInstanceAt(i);
    let b=worldBoundsAt(i);let p=(m.inverse*vec4f(world,1)).xyz;
    let toBox=max(b.lo.xyz-p,p-b.hi.xyz)*b.scale.xyz;
    let boxDistance=length(max(toBox,vec3f(0)))+min(0.0,max(toBox.x,max(toBox.y,toBox.z)));
    if(boxDistance>=settings.ranges.x){continue;}
    if(m.field.x==0xffffffffu){missing=true;continue;}
    let local=sdfValue(m,clamp(p,b.lo.xyz,b.hi.xyz));
    let candidate=max(local*b.scale.w+max(boxDistance,0.0),boxDistance);
    if(candidate<distance||(candidate==distance&&candidate<settings.ranges.x&&m.ids.x<nearest)){
      distance=candidate;nearest=m.ids.x;
    }
    if(abs(candidate)<settings.ranges.y){
      if(b.lo.w>0.5){twoSided=true;}else{oneSided=true;}
    }
  }
  let coverage=select(1.0,0.0,twoSided&&!oneSided);
  voxels[index]=GlobalVoxel(clamp(distance,-settings.ranges.x,settings.ranges.x),coverage,select(GLOBAL_SDF_VOXEL_STATUS_COMPLETE,GLOBAL_SDF_VOXEL_STATUS_MISSING_FIELD,missing),nearest);
}
