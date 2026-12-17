#define_import_path tide_gate::valve_grip
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn pigmentHash(cell:vec2<f32>)->f32{
 let q=fract(cell.xyx*vec3<f32>(.1031,.11369,.13787));
 let r=q+dot(q,q.yzx+19.19);
 return fract((r.x+r.y)*r.z);
}
fn pigment(uv:vec2<f32>,cells:vec2<f32>)->f32{
 let p=fract(uv)*cells;let lo=floor(p);let hi=lo+1.-cells*floor((lo+1.)/cells);
 let f=fract(p);let w=f*f*(3.-2.*f);
 return mix(mix(pigmentHash(lo),pigmentHash(vec2<f32>(hi.x,lo.y)),w.x),
  mix(pigmentHash(vec2<f32>(lo.x,hi.y)),pigmentHash(hi),w.x),w.y);
}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let uv=input.uv0;let tau=6.2831853;let a=tau*uv.x;let phi=tau*uv.y;
 let broad=pigment(uv,vec2<f32>(29.,7.));let grain=pigment(uv,vec2<f32>(143.,23.));
 let scrape=pigment(uv,vec2<f32>(63.,82.));
 let palm=pow(max(0.,cos(a-.38)),4.)+.78*pow(max(0.,cos(a-3.38)),6.);
 let center=.48+.14*cos(3.*a)+.092*sin(9.*a);
 let width=.03+1.20*palm+.27*pow(max(0.,cos(a-5.45)),12.);
 let angular=abs(atan2(sin(phi-center),cos(phi-center)));
 let rub=width-angular+.40*(broad-.5)+.25*(grain-.5);
 // Darkened brass shows first at the ragged contact edge. Repeated rubbing
 // exposes a smoother crown, with islands of old coating in the transition.
 let edge=clamp(tau*input.uvFootprint0.x,.035,.45);
 let exposed=smoothstep(-edge,edge,rub);
 let polished=smoothstep(.05,.45,rub+.14*(scrape-.5));
 let chip=smoothstep(.78,.88,broad*.49+grain*.51)*(1.-exposed);
 let enamel=mix(vec3<f32>(.037,.123,.130),vec3<f32>(.077,.182,.173),broad);
 let patina=mix(vec3<f32>(.12,.071,.034),vec3<f32>(.28,.172,.073),broad);
 let bronze=mix(patina,vec3<f32>(.47,.308,.135)*(.90+.16*scrape),polished);
 let color=mix(mix(enamel,patina,chip),bronze,exposed);
 let rough=mix(.40+.13*grain,mix(.53,.255,polished)+.04*scrape,exposed);
 return SurfaceData(color,normalize(input.vertexNormalWS),mix(.15,.88,max(exposed,chip)),rough,vec3<f32>(0.),1.,1.,0.,0.);
}
