#define_import_path forgeax_material::water_advanced_sampling

#if WATER_OCEAN_PATCH == true
#import forgeax_material::parameters::{material, waterOceanPatchTexture}
fn oceanPatchTextureSample(uv: vec2<f32>, row: i32) -> vec4<f32> {
  let atlas = vec2<i32>(textureDimensions(waterOceanPatchTexture));
  let dimensions = vec2<i32>(atlas.x,atlas.y/2);
  if(any(dimensions<=vec2<i32>(0))){return vec4<f32>(0.0,0.0,1.0,0.0);}
  let offset = vec2<i32>(0,row*dimensions.y);
  let pixel = fract(uv) * vec2<f32>(dimensions) - 0.5;
  let low = vec2<i32>(floor(pixel)); let fraction=fract(pixel);
  let a=(low%dimensions+dimensions)%dimensions; let b=(a+1)%dimensions;
  let value=mix(mix(textureLoad(waterOceanPatchTexture,a+offset,0),textureLoad(waterOceanPatchTexture,vec2<i32>(b.x,a.y)+offset,0),fraction.x),
    mix(textureLoad(waterOceanPatchTexture,vec2<i32>(a.x,b.y)+offset,0),textureLoad(waterOceanPatchTexture,b+offset,0),fraction.x),fraction.y);
  return select(vec4<f32>(0.0,0.0,1.0,0.0),value,dot(value.xyz,value.xyz)>0.00000001);
}
fn oceanPatchUvSample(uv: vec2<f32>) -> vec4<f32> { return oceanPatchTextureSample(uv,0); }
fn oceanPatchSample(position: vec2<f32>) -> vec4<f32> { return oceanPatchUvSample(position/material.oceanPatchDomainM); }
fn oceanPatchPreviousSample(position: vec2<f32>) -> vec4<f32> { return oceanPatchTextureSample(position/material.oceanPatchDomainM,1); }
fn oceanPatchCycleOffset(cycle: f32) -> f32 {
  let position=fract(vec2<f32>(cycle,0.0)/128.0)*128.0+vec2<f32>(-64.340622,-72.465622);
  return fract(dot(position.xyx*position.xyy,vec3<f32>(20.390625,60.703125,2.4281209)))*10.24;
}
fn oceanPatchPhaseSample(position:vec2<f32>,velocity:vec2<f32>,time:f32)->vec4<f32> {
  let pulse=max(material.oceanPatchPulseSeconds,0.000001);
#if WATER_OCEAN_ADVECTION_THREE_PHASE == true
  var sample=vec4<f32>(0.0);
  for(var phase=0u;phase<3u;phase++){
    let shifted=time+pulse*f32(phase)/3.0;let t=shifted%pulse;
    let weight=(0.5-0.5*cos(6.283185307179586*time/pulse+6.283185307179586*f32(phase)/3.0))/1.5;
    sample+=oceanPatchUvSample((position-velocity*t+oceanPatchCycleOffset(floor(shifted/pulse)))/material.oceanPatchDomainM)*weight;
  }
  return sample;
#else
  let shifted=time+0.5*pulse;let t0=time%pulse;let t1=shifted%pulse;
  let first=oceanPatchUvSample((position-velocity*t0+oceanPatchCycleOffset(floor(time/pulse)))/material.oceanPatchDomainM);
  let second=oceanPatchUvSample((position-velocity*t1+oceanPatchCycleOffset(floor(shifted/pulse)))/material.oceanPatchDomainM);
  return mix(first,second,1.0-abs(t1*2.0/pulse-1.0));
#endif
}
fn oceanPatchAdvectedSample(position:vec2<f32>,velocity:vec2<f32>,simNormal:vec3<f32>,time:f32)->vec4<f32> {
  let scaled=vec3<f32>(velocity.x,0.0,velocity.y)*material.oceanPatchAdvectionSpeed;
  let projected=(scaled-dot(scaled,simNormal)*simNormal).xz;
  let magnitude=length(projected);
  var firstDirection=vec2<f32>(1.0,0.0);
  if(magnitude>0.00000001){firstDirection=projected/magnitude;}
  var secondDirection=firstDirection;var angleWeight=0.0;
  if(material.oceanPatchBracketAngleDegrees>0.00001){
    let delta=material.oceanPatchBracketAngleDegrees*0.017453292519943295;
    let angle=(atan2(projected.y,projected.x)+6.283185307179586)%6.283185307179586;
    let remainder=angle%delta;let low=angle-remainder;
    firstDirection=vec2<f32>(cos(low),sin(low));secondDirection=vec2<f32>(cos(low+delta),sin(low+delta));angleWeight=remainder/delta;
  }
  var magnitudes=vec2<f32>(magnitude);var magnitudeWeight=0.0;
  if(material.oceanPatchBracketSpeedMPerSec>0.0000001){
    let remainder=magnitude%material.oceanPatchBracketSpeedMPerSec;
    magnitudes=vec2<f32>(magnitude-remainder,magnitude-remainder+material.oceanPatchBracketSpeedMPerSec);magnitudeWeight=remainder/material.oceanPatchBracketSpeedMPerSec;
  }
  let first=mix(oceanPatchPhaseSample(position,firstDirection*magnitudes.x,time),oceanPatchPhaseSample(position,firstDirection*magnitudes.y,time),magnitudeWeight);
  let second=mix(oceanPatchPhaseSample(position,secondDirection*magnitudes.x,time),oceanPatchPhaseSample(position,secondDirection*magnitudes.y,time),magnitudeWeight);
  return mix(first,second,angleWeight);
}
#endif
