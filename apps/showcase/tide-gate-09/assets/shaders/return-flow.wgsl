#define_import_path tide_gate::return_flow
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}

fn flow_hash(v:vec2<f32>)->f32{
 let p=fract(v.xyx*vec3<f32>(.1031,.11369,.13787));
 let q=p+dot(p,p.yzx+19.19);
 return fract((q.x+q.y)*q.z);
}
fn flow_noise(p:vec2<f32>)->f32{
 let i=floor(p);let f=fract(p);let w=f*f*(3.-2.*f);
 return mix(mix(flow_hash(i),flow_hash(i+vec2<f32>(1.,0.)),w.x),
  mix(flow_hash(i+vec2<f32>(0.,1.)),flow_hash(i+1.),w.x),w.y);
}
fn deform_vertex(input:SurfaceVertexInput)->SurfaceVertex{
 var out=surfaceVertex(input);
 let run=input.uv0.y;
 if(run>=0. && run<=1.){
  let envelope=sin(3.14159*run);
  let phase=input.positionOS.x*7.3+run*12.-input.frameTime*5.7;
  out.positionOS.x+=envelope*.015*sin(phase);
  out.positionOS.z+=envelope*.012*cos(phase*.81);
 }
 return out;
}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let uv=input.uv0;let p=input.positionOS;let t=input.frameTime;
 let original=normalize(input.vertexNormalWS);
 var n=original;var air=0.;var cover=.48;var rough=.13;var sheen=0.;
 if(uv.y<0.){
  // Distances are measured from the actual return nozzle. Expanding ripples
  // carry bubbles into a streak that broadens toward the overflow.
  let q=vec2<f32>(uv.x,uv.y+2.);
  let r=length(q);let down=max(0.,-q.y);
  let drift=vec2<f32>(q.x*11.+.66*sin(q.y*8.+t),q.y*12.+3.4*t);
  let warp=flow_noise(drift*.53);
  let bubbles=flow_noise(drift*2.8+vec2<f32>(warp*2.,.6*sin(t)));
  let swirls=flow_noise(drift+vec2<f32>(warp*2.3,-.6*warp));
  let swing=.065*sin(12.*down-1.4*t)*down;
  let crossWake=(q.x-swing)/(.095+.41*down);
  let wake=exp(-crossWake*crossWake)*smoothstep(.02,.20,down);
  let core=exp(-r*r/.018);
  let wavefront=r+.019*sin(4.8*q.x-2.2*t)+.038*swirls;
  let crest=cos(53.*wavefront-6.1*t)*exp(-3.7*r)*(.61+.51*bubbles);
  let band=(r-.128-.019*sin(15.*q.x+t*2.))/.059;
  let rim=exp(-band*band);
  air=clamp(.42*core+(.72*rim+.60*wake)*smoothstep(.24,.72,.59*bubbles+.41*swirls),0.,.94);
  let dir=q/(r+.025);
  let slope=dir*(.23*crest+.074*rim)+vec2<f32>(.037*sin(18.*q.y+t*2.1),.051*cos(13.*q.x-t*1.8));
  n=normalize(original+input.objectToWorld*vec3<f32>(slope.x,0.,slope.y));
  cover=.70+.26*air;rough=.12+.23*air;
 }else if(uv.y>3.5){
  let r=uv.y-4.;let churn=flow_noise(p.xz*13.+vec2<f32>(.91*t,-2.1*t));
  let beads=flow_noise(p.xz*39.+vec2<f32>(.53*t,3.3*t)+2.*churn);
  let rim=1.-smoothstep(.10,.43,abs(r-.41-.13*(churn-.5)));
  air=(.27+.72*rim)*smoothstep(.25,.79,.4*churn+.6*beads);
  cover=(1.-smoothstep(.48,.98,r))*(.22+.68*air);rough=.25+.31*air;
  n=normalize(original+vec3<f32>(.15*(beads-.5),0.,.19*(churn-.5)));
 }else{
  let isJet=uv.y>1.5;let run=select(uv.y,uv.y-2.,isJet);
  let a=6.28318*uv.x;
  let crease=sin(3.*a+.72*sin(7.*run-4.1*t+p.x*1.7));
  let current=sin(8.*a+11.*run-4.7*t+p.x*3.);
  let gas=flow_noise(vec2<f32>(p.x*29.+cos(a)*2.8,run*12.-t*4.8));
  air=smoothstep(.35,.98,run)*smoothstep(.43,.83,gas)*.63;
  n=normalize(original+.13*normalize(input.tangentWS.xyz)*crease+.040*vec3<f32>(current,0.,-crease));
  let rim=pow(1.-clamp(abs(dot(n,normalize(input.viewDirectionWS))),0.,1.),2.);
  cover=clamp(.23+.37*rim+.21*air+.095*(.5+.5*current),.20,.85);
  rough=.095+.18*air;
  if(isJet){
   // A transparent core carries rotating surface folds. Air enters from
   // the rim and spreads across the core only as the jet approaches impact.
   let fold=a+.42*sin(7.*run-5.3*t)+.23*sin(13.*run-7.1*t+sin(a));
   let flute=.5+.5*cos(4.*fold+.41*sin(2.*a+run*7.));
   let pockets=flow_noise(vec2<f32>(5.*cos(a)+3.*sin(a),13.*run-5.2*t));
   let film=smoothstep(.39,.91,flute);
   let bubbles=smoothstep(.43,.76,pockets)*smoothstep(.14,.90,run);
   air=clamp(.10+.32*film+.48*bubbles,0.,.9);
   sheen=(.24+.76*rim)*(.22+.78*film);
   cover=.44+.19*film+.24*bubbles;
   rough=.10+.15*bubbles;
  }else{
   // The quick side of a crest thins first. Transmitted gaps follow the
   // falling water rather than extending as straight stripes to the pool.
   let twist=a+.49*sin(12.*run-4.8*t+4.2*p.x);
   let shreds=flow_noise(vec2<f32>(2.9*cos(twist)+3.*sin(twist),12.*run-5.5*t));
   cover*=mix(1.,.27+.73*smoothstep(.19,.67,shreds),smoothstep(.26,.94,run));
   air+=.28*smoothstep(.43,.77,shreds)*smoothstep(.47,.97,run);
  }
 }
 let fresnel=pow(1.-clamp(abs(dot(n,normalize(input.viewDirectionWS))),0.,1.),2.8);
 let clear=mix(vec3<f32>(.021,.072,.074),vec3<f32>(.106,.19,.19),fresnel);
 let color=mix(clear,vec3<f32>(.48,.59,.53),air);
 let reflected=vec3<f32>(.049,.084,.092)*(.13+.86*fresnel)*(1.-air)+vec3<f32>(.15,.21,.22)*sheen;
 return SurfaceData(color,n,.055,rough,reflected,1.,cover,0.,.87);
}
