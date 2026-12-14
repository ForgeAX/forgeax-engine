__FX_RTPL_0__
fn sdfNormal(m: Instance,p: vec3f) -> vec3f {
  let h=select(m.origin.w,m.origin.w*0.5,m.error.w>0.5);let g=vec3f(sdfValue(m,p+vec3f(h,0,0))-sdfValue(m,p-vec3f(h,0,0)),
    sdfValue(m,p+vec3f(0,h,0))-sdfValue(m,p-vec3f(0,h,0)),sdfValue(m,p+vec3f(0,0,h))-sdfValue(m,p-vec3f(0,0,h)));
  let n=transpose(mat3x3f(m.inverse[0].xyz,m.inverse[1].xyz,m.inverse[2].xyz))*g;
  return n/max(length(n),1e-20);
}
fn traceSdf(ray: Ray, instanceCount: u32, maxSteps: u32, rayDistanceExpansion: bool) -> SdfHit {
var result=SdfHit(vec4u(__FX_RTPL_1__u,0xffffffffu,0xffffffffu,0xffffffffu),vec4f(ray.tMax,0,0,0),vec4f(0),vec4f(0));
  var totalSteps=0u;
  for(var i=0u;i<instanceCount;i++){
    if((sdfInstanceMask(i)&ray.mask.x)==0u){continue;}
    if(!sdfInstanceValid(i)){result.state.x=__FX_RTPL_2__u;return result;}
    let m=sdfInstanceAt(i);
    let o=(m.inverse*vec4f(ray.origin,1)).xyz;let d=(m.inverse*vec4f(ray.direction,0)).xyz;
    let visibility=m.error.w>0.5;let lo=select(m.origin.xyz,m.origin.xyz+vec3f(m.origin.w),visibility);
    var near=ray.tMin;var far=ray.tMax;var overlap=true;
    for(var axis=0u;axis<3u;axis++){
      if(d[axis]==0.0){if(o[axis]<lo[axis]||o[axis]>m.extent[axis]){overlap=false;}}
      else{let a=(lo[axis]-o[axis])/d[axis];let b=(m.extent[axis]-o[axis])/d[axis];near=max(near,min(a,b));far=min(far,max(a,b));}
    }
    if(!overlap||near>far||near>result.metrics.x){continue;}
    var t=near;var status=__FX_RTPL_3__u;var steps=0u;var insideHeuristic=0.0;
    if(m.field.x==0xffffffffu){status=__FX_RTPL_4__u;}
    else if(visibility){
      let speed=length(d);var maxDistance=0.0;
      for(var step=0u;step<maxSteps;step++){
        steps++;let value=sdfValue(m,o+d*t);
        if(step==0u && near==ray.tMin && value<0.0){insideHeuristic=1.0;}
        maxDistance=max(maxDistance,value);
        let expansionDistance=select(maxDistance,t*speed,rayDistanceExpansion);
        let expansion=m.error.x*clamp(expansionDistance/(2.0*m.error.x),0.0,1.0);
        // A zero sample at the first closed-interval contact is a surface even
        // when clearance history has not accumulated any expansion yet.
        if(value<=expansion){
          t=clamp(t+(value-expansion)/speed,near,far);status=__FX_RTPL_5__u;break;
        }
        let next=t+max(value,m.error.z)/speed;
        if(next<=t){status=__FX_RTPL_6__u;break;}
        t=next;
        if(t>far+expansion/speed || t>result.metrics.x){break;}
        if(step+1u==maxSteps){status=__FX_RTPL_7__u;}
      }
    }else {
      for(var step=0u;step<maxSteps;step++){
        if(t>far||t>result.metrics.x){break;}
        steps++;let p=o+d*t;let value=sdfValue(m,p);
        if(value < -m.error.x && step==0u && near==ray.tMin){status=__FX_RTPL_8__u;break;}
        if(value<=m.error.x+m.origin.w*0.02){status=__FX_RTPL_9__u;break;}
        let advance=(value-m.error.x)*0.9/length(d);
        if(t+advance<=t){status=__FX_RTPL_10__u;break;}
        t+=advance;
        if(step+1u==maxSteps && t<=far){status=__FX_RTPL_11__u;}
      }
    }
    totalSteps+=steps;
    if(status!=__FX_RTPL_12__u && t<=result.metrics.x){
      var n=vec3f(0);if(status==__FX_RTPL_13__u||status==__FX_RTPL_14__u){n=sdfNormal(m,o+d*t);}
      result=SdfHit(vec4u(status,m.ids.xyz),vec4f(t,m.error.y,0,insideHeuristic),vec4f(ray.origin+ray.direction*t,1),vec4f(n,0));
    }
  }
  result.metrics.z=f32(totalSteps);return result;
}
