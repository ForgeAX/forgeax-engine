#define_import_path tide_gate::landing_caisson
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn stone_hash(c:vec2<f32>)->f32 {
 let h=fract(c.xyx*vec3<f32>(.1031,.11369,.13787));
 let q=h+dot(h,h.yzx+19.19);
 return fract((q.x+q.y)*q.z);
}
// Height and first derivative of a continuous aggregate field.
fn stone_field(p:vec2<f32>)->vec3<f32>{
 let c=floor(p);let f=fract(p);let w=f*f*(3.-2.*f);let dw=6.*f*(1.-f);
 let a=stone_hash(c);let b=stone_hash(c+vec2<f32>(1.,0.));
 let d=stone_hash(c+vec2<f32>(0.,1.));let e=stone_hash(c+vec2<f32>(1.));
 return vec3<f32>(mix(mix(a,b,w.x),mix(d,e,w.x),w.y),
  mix(b-a,e-d,w.y)*dw.x,mix(d-a,e-b,w.x)*dw.y);
}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let p=input.positionWS;let n=normalize(input.vertexNormalWS);
 let s=dot(p.xz,vec2<f32>(.81,.67));let h=input.uv0.y;
 let broad=stone_field(vec2<f32>(s*2.7,p.y*3.9)).x;
 let grit=stone_field(vec2<f32>(s*63.,p.y*76.));
 let gritRead=1.-smoothstep(.002,.025,max(input.uvFootprint0.x,input.uvFootprint0.y));
 let grain=mix(.5,grit.x,gritRead);
 let saltBreak=stone_field(vec2<f32>(s*13.1,p.y*19.)).x;
 let trickle=stone_field(vec2<f32>(s*27.,p.y*2.4)).x;
 let rock=mix(vec3<f32>(.18,.176,.145),vec3<f32>(.43,.403,.323),.58*broad+.42*grain);
 // Wet stone, intermittently exposed growth and the edge left by an older tide.
 let wet=1.-smoothstep(.025,.23+.07*broad,h);
 let growth=(1.-smoothstep(.19,.38+.08*saltBreak,h))*(.44+.56*trickle);
 let mark=h-(.50+.13*broad+.057*saltBreak);
 let crust=(1.-smoothstep(.014,.057,abs(mark)))*smoothstep(.27,.71,saltBreak+.22*grain);
 let face=smoothstep(.65,.95,n.z);
 // Oxide streaks begin at the anchor sockets of the recovery irons.
 let u=input.uv0.x;let drift=.014*(trickle-.5);
 let underSocket=min(abs(u+.73+drift),abs(u+.17+drift));
 let rust=(1.-smoothstep(.015,.084,underSocket))*face*(1.-smoothstep(.48,.56,p.y))*(.43+.57*trickle);
 let joint=1.-smoothstep(.008,.022,abs(p.y-.33));
 var color=mix(rock,vec3<f32>(.059,.084,.073),wet*.88);
 color=mix(color,vec3<f32>(.068,.082,.044),growth*.70);
 color=mix(color,vec3<f32>(.60,.52,.36),crust*.67);
 color=mix(color,vec3<f32>(.197,.094,.042),rust*.70)*(1.-.24*joint);
 let rough=clamp(.75+.11*grain-.43*wet+.08*crust,.26,.94);
 let micro=vec3<f32>(.81*grit.y,grit.z,.67*grit.y);
 let normal=normalize(n-(micro-n*dot(micro,n))*.10*gritRead*(1.-wet*.55));
 return SurfaceData(color,normal,0.,rough,vec3<f32>(0.),1.,1.,0.,0.);
}
