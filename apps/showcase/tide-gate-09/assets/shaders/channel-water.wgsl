#define_import_path tide_gate::channel_water
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn foamNoise(p:vec2<f32>)->f32{
 let i=floor(p);let f=fract(p);let t=f*f*(3.-2.*f);
 let a=vec4<f32>(dot(i,vec2<f32>(127.1,311.7)))+vec4<f32>(0.,127.1,311.7,438.8);
 let h=fract(sin(a)*4375.63);
 return mix(mix(h.x,h.y,t.x),mix(h.z,h.w,t.x),t.y);
}
// Return aerated cover and the lateral slope of the expanding impact rings.
fn discharge(p:vec2<f32>,site:vec4<f32>,time:f32)->vec3<f32>{
 let d=p-site.xy;
 if(dot(d,d)>12.25){return vec3<f32>(0.);}
 let width=length(site.zw);let dir=site.zw/width;let cross=vec2<f32>(-dir.y,dir.x);
 let down=dot(d,dir);let side=dot(d,cross);
 let spread=.26+.48*width+max(down,0.)*.22;
 let shear=side+.13*sin(down*5.-time*2.3)+.067*sin(down*13.+side*3.5+time*2.6);
 let stream=max(0.,down);let r=length(vec2<f32>(shear/spread,(down-.30)/(.63+.24*stream)));
 let wavePos=vec2<f32>(shear*7.8,down*5.3-time*1.7);
 let eddies=foamNoise(wavePos+vec2<f32>(foamNoise(wavePos*.77)*1.91,0.));
 let bubbles=foamNoise(wavePos*3.3+vec2<f32>(0.,time*.62));
 let fold=2.*eddies-1.;
 let cloud=(1.-smoothstep(.08,1.66,r))*(.24+.85*smoothstep(.19,.78,eddies));
 let core=cloud*(.48+.52*smoothstep(.14,.64,bubbles));
 let dist=length(vec2<f32>(shear/spread,down));let wave=sin(dist*14.-time*4.3+.82*fold);
 let ring=smoothstep(.78,.98,wave)*(1.-smoothstep(.65,2.80,dist))*(.03+.19*eddies);
 return vec3<f32>(clamp(core+ring,0.,1.),normalize(d+vec2<f32>(.0001))*(.11*wave+.065*fold)*(1.-smoothstep(.55,2.8,dist)));

}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let p=input.positionWS.xz;let time=input.frameTime;
 let waveX=.032*cos(dot(p,vec2<f32>(1.2,.84))+time*1.38)+.019*cos(dot(p,vec2<f32>(4.27,-3.9))-time*2.3);
 let waveZ=.025*sin(dot(p,vec2<f32>(.85,-1.4))-time*.94)+.021*sin(dot(p,vec2<f32>(3.7,4.2))+time*2.6);
 let cell=floor(p*1.33);let seed=fract(sin(dot(cell,vec2<f32>(83.7,19.11)))*15732.12);
 let delta=fract(p*1.33)-vec2<f32>(.25+.5*seed,.22+.54*fract(seed*48.));
 let radius=max(.0001,length(delta));let age=fract(time*.72+seed);
 let front=radius-age*.52;
 let ripple=.033*exp(-front*front*790.)*(1.-age)*(1.-smoothstep(.29,.49,radius));
 var strike=vec3<f32>(0.);
 // Each group contributes only within reach of its tower's three outlets.
 if(distance(p,material.outlet0.xy)<26.){
  strike=discharge(p,material.outlet0,time)+discharge(p,material.outlet1,time)+discharge(p,material.outlet2,time);
 }else if(distance(p,material.outlet3.xy)<26.){
  strike=discharge(p,material.outlet3,time)+discharge(p,material.outlet4,time)+discharge(p,material.outlet5,time);
 }
 let detail=strike.yz+vec2<f32>(waveX,waveZ)+ripple*delta/radius;let n=normalize(input.vertexNormalWS+vec3<f32>(detail.x,0.,detail.y));
 let tint=material.channelTint.rgb;let eddy=.5+.5*sin(dot(p,vec2<f32>(.59,.34))+time*.3);
 let air=smoothstep(.025,.70,strike.x);
 return SurfaceData(mix(tint*(.83+.16*eddy),vec3<f32>(.46,.60,.58),air),n,mix(.37,.03,air),.115+.045*eddy+.34*air,vec3<f32>(.022,.037,.035)*air,1.,1.,0.,air);
}
