#define_import_path tide_gate::falling_stream
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn streamNoise(p:vec2<f32>)->f32{
 let i=floor(p);let f=fract(p);let w=f*f*(3.-2.*f);
 let h=fract(sin(vec4<f32>(dot(i,vec2<f32>(127.1,311.7)))+vec4<f32>(0.,127.1,311.7,438.8))*4375.63);
 return mix(mix(h.x,h.y,w.x),mix(h.z,h.w,w.x),w.y);
}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let uv=input.uv0;let p=input.positionWS;let t=input.frameTime;
 let seed=dot(p.xz,vec2<f32>(.62,-.89));
 if(uv.y>1.5){
  let r=uv.y-2.;let drift=p.xz*6.5+vec2<f32>(.41,-.86)*t;
  let churn=streamNoise(drift+vec2<f32>(streamNoise(drift*.72-t*.18),0.));
  let cells=streamNoise(drift*4.3+vec2<f32>(0.,t*.74));
  let air=smoothstep(.19,.76,churn*.71+cells*.29);
  let n=normalize(input.vertexNormalWS+vec3<f32>((churn-.5)*.22,0.,(cells-.5)*.17));
  let color=mix(vec3<f32>(.10,.25,.24),vec3<f32>(.48,.63,.58),.22+.78*air);
  let cover=(1.-smoothstep(.66,.99,r))*(.39+.45*air);
  return SurfaceData(color,n,0.,.26+.32*air,color*.065,1.,cover,0.,.44);
 }
 let run=uv.y;let x=uv.x;
 let drift=x+.072*sin(run*7.7-t*1.5+seed)+.038*sin(13.*run-t*2.8+x*4.2);
 let ridge=.5+.5*sin(drift*11.2+1.1*sin(drift*5.3+run*5.-t*.94));
 let bulge=.5+.5*sin(drift*24.-run*5.2+.82*sin(run*10.8-t*3.2+seed));
 let swell=.5+.5*sin(run*26.4-t*8.2+1.5*sin(drift*7.+seed+run*2.));
 let pockets=smoothstep(.48,.85,swell*.46+bulge*.31+ridge*.23);
 let entrained=smoothstep(.23,.89,run);
 let filaments=streamNoise(vec2<f32>(drift*48.+1.5*bulge,run*10.-t*3.7));
 let shreds=smoothstep(.18,.62,filaments+.23*ridge-.12*swell);
 let air=(.16+.81*entrained)*pockets+.14*entrained+.27*entrained*filaments;
 let coverage=mix(1.,.07+.93*shreds,smoothstep(.34,.91,run));
 let normal=normalize(input.vertexNormalWS+input.tangentWS.xyz*((ridge-.5)*.42+(bulge-.5)*.16)+vec3<f32>(0.,(swell-.5)*.092,0.));
 let rim=pow(1.-clamp(abs(dot(normal,normalize(input.viewDirectionWS))),0.,1.),2.1);
 let scatter=mix(material.flowColor.rgb,vec3<f32>(.49,.64,.60),.19+air*.69+rim*.11);
 return SurfaceData(scatter,normal,0.,.14+.24*air,scatter*(.035+.09*air),1.,coverage*clamp(.32+ridge*.16+.51*air+.15*rim,.18,.92),0.,.9);
}
