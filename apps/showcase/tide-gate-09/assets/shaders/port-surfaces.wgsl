#define_import_path tide_gate::port_surfaces
struct Settings { kind: f32, _textureSize: vec2<f32> };
@group(0) @binding(0) var<uniform> s: Settings;
fn hash(p:vec2<f32>)->f32 { let q=fract(vec3<f32>(p.xyx)*vec3<f32>(.1031,.11369,.13787));let r=q+dot(q,q.yzx+19.19);return fract((r.x+r.y)*r.z); }
fn noise(p:vec2<f32>)->f32 {let i=floor(p);let k=fract(p);let v=k*k*(3.-2.*k);return mix(mix(hash(i),hash(i+vec2<f32>(1.,0.)),v.x),mix(hash(i+vec2<f32>(0.,1.)),hash(i+1.),v.x),v.y);}
fn edge(a:vec2<f32>)->f32 {let d=min(a,1.-a);return min(d.x,d.y);}
fn box(p:vec2<f32>, c:vec2<f32>, r:vec2<f32>)->f32 {let d=abs(p-c)-r;return 1.-smoothstep(-.003,.003,max(d.x,d.y));}
@fragment fn swatch(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let grain=hash(pos.xy);let scale=vec2<f32>(3.,5.);
 var c=vec3<f32>(.4);let k=u32(s.kind+.5);
 if(k==0u){
  var q=uv*scale;q.x+=floor(q.y)*.5;let p=fract(q);let e=edge(p);
  let stone=.071+.054*noise(uv*17.)+.034*grain+.043*hash(floor(q))+.028*noise(uv*73.);
  c=vec3<f32>(.84,.93,1.)*stone*mix(.26,1.,smoothstep(.002,.015,e));c+=.035*exp(-pow((e-.015)*170.,2.));
 }else if(k==1u||k==2u||k==3u){
  let grid=vec2<f32>(2.,3.);let f=floor(uv*grid);let p=fract(uv*grid);let e=edge(p);let h=hash(f);
  let v=select(.25,.74,k==2u)*(.9+.16*h+.046*grain+.042*noise(uv*19.));c=vec3<f32>(v*.94,v,v*1.04)*(.34+.66*smoothstep(.002,.013,e));
  let screw=length(abs(p-.5)-vec2<f32>(.455,.455));c*=.50+.5*smoothstep(.012,.025,screw);c+=.075*exp(-pow(140.*(screw-.023),2.));
  let vent=box(p,vec2<f32>(.67,.22),vec2<f32>(.21,.10));c*=1.-.68*vent*(1.-smoothstep(.15,.55,fract(p.y*48.)))*select(.4,1.,h>.45);
  let label=box(p,vec2<f32>(.2,.78),vec2<f32>(.087,.035));c=mix(c,vec3<f32>(.1,.14,.15),label*.6);
  c+=label*.13*step(.5,fract(p.x*90.));
  let seamOxide=exp(-e*92.)*(.34+.68*noise(vec2<f32>(uv.x*88.,uv.y*19.)));
  let chips=smoothstep(.72,.87,noise(uv*147.)*.60+noise(uv*61.)*.40)*smoothstep(.46,.60,noise(uv*18.)+seamOxide);
  c=mix(c,vec3<f32>(.18,.135,.082)+grain*.065,seamOxide*.25+chips*.53);
  let scratch=smoothstep(.93,.98,noise(vec2<f32>(uv.x*13.+uv.y*29.,uv.y*380.)));c+=scratch*.10;
  if(k==3u){c*=.45+.55*smoothstep(.12,.35,fract(p.x*19.));}
 }
 return vec4<f32>(max(c,vec3<f32>(0.)),1.);
}

@fragment fn wetMetal(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;
 var q=uv*vec2<f32>(3.,5.);q.x+=floor(q.y)*.5;let seam=edge(fract(q));
 let pooling=smoothstep(.21,.58,noise(uv*6.)*.69+noise(uv*23.)*.31);
 let pavingRough=mix(.69,.095,pooling)+.24*(1.-smoothstep(.006,.021,seam));
 let paintRough=.40+.21*noise(uv*28.)-.12*smoothstep(.92,.98,hash(floor(uv*151.)));
 let paving=u32(s.kind+.5)==0u;
 return vec4<f32>(1.,select(paintRough,pavingRough,paving),select(.52,.20,paving),1.);
}

// A metric relief profile supplies consistent rivet, seam and drain normals under moving lights.
fn relief(uv:vec2<f32>,kind:u32)->f32{
 if(kind==0u){
   var q=uv*vec2<f32>(3.,5.);q.x+=floor(q.y)*.5;let e=edge(fract(q));
   let aggregate=noise(uv*67.)*.21+noise(uv*23.)*.22;
   return .54*smoothstep(.002,.033,e)+aggregate*(.48+smoothstep(.19,.7,noise(uv*7.))*.52);
 }
 let p=fract(uv*vec2<f32>(2.,3.));let e=edge(p);let bolt=length(abs(p-.5)-vec2<f32>(.455,.455));
 let fastener=.45*(1.-smoothstep(.013,.032,bolt))-.27*(1.-smoothstep(.002,.007,abs(p.x-.045)))*(1.-smoothstep(.007,.021,bolt));
 let vent=box(p,vec2<f32>(.67,.22),vec2<f32>(.21,.10));
 return .39*smoothstep(.001,.025,e)+fastener-.23*vent*(1.-smoothstep(.15,.55,fract(p.y*48.)))+.055*noise(uv*83.);
}
@fragment fn normalDetail(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let stepUV=1./s._textureSize;let kind=u32(s.kind+.5);
 let dx=relief(uv+vec2<f32>(stepUV.x,0.),kind)-relief(uv-vec2<f32>(stepUV.x,0.),kind);
 let dy=relief(uv+vec2<f32>(0.,stepUV.y),kind)-relief(uv-vec2<f32>(0.,stepUV.y),kind);
 let normal=normalize(vec3<f32>(-dx*1.9,-dy*1.9,1.));
 return vec4<f32>(normal*.5+.5,1.);
}

@fragment fn upholstery(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;
 let weave=.78+.14*sin(uv.x*844.)*cos(uv.y*427.)+.08*cos(uv.x*522.+uv.y*112.);
 let stain=noise(uv*8.)*.13+hash(at.xy)*.057;
 let seam=1.-smoothstep(.004,.013,abs(abs(uv.x-.5)-.39));
 let stitch=seam*smoothstep(.21,.5,fract(uv.y*87.));
 let teal=vec3<f32>(.067,.22,.248)*(weave+stain);
 return vec4<f32>(mix(teal,vec3<f32>(.32,.40,.37),stitch*.69),1.);
}
@fragment fn information(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let edgeV=step(.045,edge(uv));var c=vec3<f32>(.015,.042,.049);
 let row=floor(uv.y*10.);let y=fract(uv.y*10.);
 let columns=vec2<f32>(57.,10.);let cell=floor(uv*columns);let p=fract(uv*columns);
 let glyph=step(.32,hash(vec2<f32>(cell.x+floor(p.x*3.),cell.y*6.+floor(p.y*4.))))*box(p,vec2<f32>(.5,.50),vec2<f32>(.37,.23));
 let run=step(uv.x,.28+hash(vec2<f32>(row,12.))*.42);
 c+=glyph*run*vec3<f32>(.31,.68,.71)*edgeV;
 c+=step(.95,y)*vec3<f32>(.064,.124,.13);
 c+=box(uv,vec2<f32>(.83,.5),vec2<f32>(.084,.37))*(.09+.29*step(.55,fract(uv.y*10.)))*vec3<f32>(.96,.56,.19);
 let top=box(uv,vec2<f32>(.30,.08),vec2<f32>(.23,.024));c+=top*vec3<f32>(.13,.69,.7);
 return vec4<f32>(c,1.);
}
@fragment fn liner(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let q=at.xy/s._textureSize;let dust=.018*noise(q*9.)+.014*noise(q*62.);
 let grain=hash(at.xy)*.018;let lamination=.012*cos(q.y*488.);
 return vec4<f32>(vec3<f32>(.38,.421,.441)*(1.-dust+grain+lamination),1.);
}
@fragment fn cabFloor(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let grain=hash(at.xy);let grit=smoothstep(.78,.95,noise(uv*190.));
 let walk=.23+.18*noise(uv*6.)+.12*noise(uv*23.);
 let groove=1.-smoothstep(.012,.072,abs(fract(uv.x*12.+uv.y*4.)-.5));
 let c=vec3<f32>(.081,.105,.113)*(walk+.66+grain*.14-groove*.19)+grit*.019;
 return vec4<f32>(c,1.);
}

@fragment fn mineral(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;
 let q=uv*vec2<f32>(2.,3.);let course=floor(q.y);let tile=vec2<f32>(q.x+.5*course,q.y);
 let f=fract(tile);let e=edge(f);let variation=hash(floor(tile));
 let salt=noise(uv*33.)*.048+hash(at.xy)*.045;
 let damp=(1.-smoothstep(.015,.28,e))*.16+noise(vec2<f32>(uv.x*71.,uv.y*6.))*.12;
 let stone=vec3<f32>(.65,.66,.60)*(.89+variation*.13+salt-damp);
 let joint=.58+.42*smoothstep(.001,.014,e);
 return vec4<f32>(stone*joint,1.);
}
@fragment fn seamMetal(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let p=fract(uv*vec2<f32>(7.,2.));
 let bead=exp(-pow((p.x-.065)*29.,2.));let shadow=exp(-pow((p.x-.10)*35.,2.));
 let run=noise(vec2<f32>(uv.x*63.,uv.y*4.))*.55+noise(uv*25.)*.45;
 let metal=mix(vec3<f32>(.18,.261,.25),vec3<f32>(.275,.40,.375),run);
 let oxidation=(1.-smoothstep(.0,.19,min(p.y,1.-p.y)))*(.17+run*.29);
 return vec4<f32>(mix(metal,vec3<f32>(.30,.23,.156),oxidation)*(.84+bead*.36-shadow*.18+hash(at.xy)*.053),1.);
}

fn leafRib(u:f32,v:f32)->f32{
 let span=abs(u-.5);let midrib=exp(-span*61.);
 let stripe=abs(fract(6.*u+.15*sin(v*8.+u*3.))-.5);
 let fold=exp(-abs(fract(11.*u+.07*sin(4.7*v))-.5)*23.);
 return .63*midrib+.19*exp(-stripe*14.)+.083*fold+.036*noise(vec2<f32>(u*67.,v*39.));
}
@fragment fn botanical(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let u=fract(uv.x*3.);let v=uv.y;let n=noise(vec2<f32>(u*8.,v*14.));
 let grain=hash(at.xy)*.014;var c=vec3<f32>(0.);
 if(uv.x<.33333){
  let edgeTint=smoothstep(.36,.51,abs(u-.5));let vein=leafRib(u,v);
  c=mix(vec3<f32>(.033,.105,.050),vec3<f32>(.135,.264,.080),.18+.50*v+.26*n);
  let edgeDry=edgeTint*smoothstep(.34,.75,v+.22*noise(vec2<f32>(u*13.,v*24.)));
  let stain=smoothstep(.69,.83,noise(vec2<f32>(u*21.+v*3.,v*37.)))*smoothstep(.56,.92,v);
  c=mix(c,vec3<f32>(.23,.34,.105),edgeTint*.28+vein*.64);
  c=mix(c,vec3<f32>(.29,.207,.074),edgeDry*.48+stain*.29);
  c+=vec3<f32>(.018,.021,.009)*sin(u*83.+.55*sin(v*4.));
 }else if(uv.x<.666667){
  let throat=exp(-pow((u-.5)*6.,2.))*exp(-pow((v-.24)*3.6,2.));
  let filigree=pow(.5+.5*cos(u*87.+7.*v+3.1*sin(10.*v+u*4.)),7.);
  c=mix(vec3<f32>(.125,.054,.195),vec3<f32>(.51,.32,.59),.24+.53*v+.17*n);
  c=mix(c,vec3<f32>(.70,.27,.045),throat*.90);c*=1.-.21*filigree*(1.-v*.5);
 }else{
  c=mix(vec3<f32>(.116,.061,.029),vec3<f32>(.43,.30,.135),.22+.41*n+.24*hash(floor(vec2<f32>(u*62.,v*117.))));
 }
 return vec4<f32>(c+grain,1.);
}
// Coordinates run from stalk to tip. Secondary veins leave the central
// midrib in staggered pairs and fade towards the margin.
fn nurseryVeins(u:f32,v:f32)->vec2<f32>{
 let x=(u-.5)*2.;let lateral=abs(x);
 let mid=exp(-pow(lateral/(.025+.020*(1.-v)),2.))*(1.-.70*v);
 let phase=v*8.35-lateral*(1.51-.56*lateral)+.13*sin(6.1*v)+select(0.,.34,x>0.);
 let ridge=abs(fract(phase+.5)-.5);
 let side=exp(-pow(ridge/.044,2.))*smoothstep(.035,.12,lateral)*(1.-smoothstep(.65,.99,lateral));
 return vec2<f32>(mid,side);
}
@fragment fn nurseryColor(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;
 if(uv.x>=.875){
  let q=vec2<f32>((uv.x-.875)*8.,uv.y);
  let grains=noise(q*vec2<f32>(19.,32.))+.20*hash(at.xy);
  return vec4<f32>(mix(vec3<f32>(.065,.038,.024),vec3<f32>(.29,.167,.078),grains),1.);
 }
 let u=uv.x/.875;let v=uv.y;let x=abs(2.*u-1.);
 let cloud=noise(vec2<f32>(u*6.,v*10.));let vein=nurseryVeins(u,v);
 var col=mix(vec3<f32>(.034,.117,.069),vec3<f32>(.18,.31,.125),.13+.50*cloud+.25*v);
 col=mix(col,vec3<f32>(.26,.35,.15),.54*vein.x+.19*vein.y);
 col=mix(col,vec3<f32>(.255,.255,.108),.22*smoothstep(.82,1.,x)*smoothstep(.48,.98,v));
 return vec4<f32>(col+(hash(at.xy)-.5)*.009,1.);
}
@fragment fn nurseryNormal(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let u=uv.x/.875;let du=1./(.875*s._textureSize.x);
 let dv=1./s._textureSize.y;let weights=vec2<f32>(.91,.39);
 let nx=dot(nurseryVeins(u+du,uv.y)-nurseryVeins(u-du,uv.y),weights);
 let ny=dot(nurseryVeins(u,uv.y+dv)-nurseryVeins(u,uv.y-dv),weights);
 let n=select(normalize(vec3<f32>(-nx,-ny,1.)),vec3<f32>(0.,0.,1.),uv.x>=.875);
 return vec4<f32>(n*.5+.5,1.);
}
@fragment fn nurseryResponse(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let u=uv.x/.875;let v=uv.y;
 let cells=noise(vec2<f32>(u*27.,v*51.));let margin=smoothstep(.33,.50,abs(u-.5));
 let vein=nurseryVeins(u,v);
 let dew=smoothstep(.69,.83,cells+.080*sin(v*14.))*smoothstep(.12,.62,v)*(1.-margin);
 let leaf=clamp(.58+.15*margin+.10*cells-.080*vein.x-.075*vein.y-.16*dew,.34,.87);
 return vec4<f32>(1.,select(leaf,.64+.25*cells,uv.x>=.875),0.,1.);
}

@fragment fn botanicalNormal(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let u=fract(uv.x*3.);let du=3./s._textureSize.x;
 let nx=(leafRib(u+du,uv.y)-leafRib(u-du,uv.y))*select(.43,1.0,uv.x<.3333);
 let norm=normalize(vec3<f32>(-nx,(hash(at.xy)-.50)*.045,1.));return vec4<f32>(norm*.5+.5,1.);
}

// Repeated local coordinates follow the fibre lay instead of world space.
fn lineSurface(uv:vec2<f32>)->vec3<f32>{
 let lay=uv.x*3.-uv.y;
 let valley=.5+.5*cos(lay*6.2831853);
 let yarn=.5+.5*cos((uv.x*21.+uv.y*2.)*6.2831853);
 let nap=.5+.5*cos((uv.x*61.-uv.y*7.)*6.2831853);
 return vec3<f32>(valley,yarn,nap);
}
@fragment fn hawserColor(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let f=lineSurface(uv);
 let tracer=1.-smoothstep(.035,.081,abs(fract(uv.x*3.-uv.y+.21)-.5));
 let hemp=mix(vec3<f32>(.105,.071,.039),vec3<f32>(.49,.420,.303),.18+.52*f.x+.18*f.y+.09*f.z);
 return vec4<f32>(mix(hemp,vec3<f32>(.034,.129,.123),tracer*.53),1.);
}
@fragment fn hawserNormal(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;
 let p=(uv.x*3.-uv.y)*6.2831853;let q=(uv.x*21.+uv.y*2.)*6.2831853;
 let nx=.32*sin(p)+.19*sin(q);let ny=-.16*sin(p)+.09*sin(q);
 return vec4<f32>(normalize(vec3<f32>(nx,ny,1.))*.5+.5,1.);
}
// Repeat the coating across pipe joints without an edge in the baked maps.
fn coatingNoise(uv:vec2<f32>,cells:vec2<f32>)->f32{
 let p=fract(uv)*cells;let base=floor(p);let next=base+1.-cells*floor((base+1.)/cells);
 let t=fract(p);let w=t*t*(3.-2.*t);
 return mix(mix(hash(base),hash(vec2<f32>(next.x,base.y)),w.x),
            mix(hash(vec2<f32>(base.x,next.y)),hash(next),w.x),w.y);
}
fn marineWear(uv:vec2<f32>)->vec3<f32>{
 let substrate=coatingNoise(uv,vec2<f32>(5.,7.));
 let island=.47*substrate+.37*coatingNoise(uv,vec2<f32>(31.,37.))+.16*coatingNoise(uv,vec2<f32>(111.,97.));
 let chipped=smoothstep(.695,.741,island);
 let bare=smoothstep(.745,.803,island);
 return vec3<f32>(chipped,bare,substrate);
}
@fragment fn marineColor(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let w=marineWear(uv);
 let enamel=mix(vec3<f32>(.047,.142,.149),vec3<f32>(.084,.201,.195),w.z);
 let oxide=mix(vec3<f32>(.13,.063,.03),vec3<f32>(.215,.106,.053),coatingNoise(uv,vec2<f32>(84.)));
 return vec4<f32>(mix(mix(enamel,oxide,w.x),vec3<f32>(.25,.265,.25),w.y),1.);
}
@fragment fn marineResponse(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let w=marineWear(pos.xy/s._textureSize);
 let rough=mix(mix(.33,.51,w.z),.76,w.x);
 return vec4<f32>(1.,mix(rough,.38,w.y),mix(.13,.84,w.y),1.);
}

// One chart per door leaf runs from the meeting stile to the hinge and from
// threshold to lintel. Both maps use the same contact and drainage masks.
fn pressureWear(uv:vec2<f32>)->vec3<f32>{
 let grain=noise(uv*vec2<f32>(122.,215.));
 let gasket=length((uv-vec2<f32>(.5,.6335))/vec2<f32>(.287,.140));
 let run=exp(-abs(uv.x-.890)*85.)*
  (exp(-abs(uv.y-.154)*13.)+exp(-abs(uv.y-.421)*12.)+exp(-abs(uv.y-.905)*16.));
 let fromPort=exp(-abs(uv.x-.57)*99.)*smoothstep(.25,.48,uv.y)*(1.-smoothstep(.48,.50,uv.y));
 let corrosion=clamp((run+fromPort+.32*exp(-abs(gasket-1.)*22.))*(.42+.58*grain),0.,1.);
 let grip=length((uv-vec2<f32>(.50,.470))/vec2<f32>(.256,.037));
 let rub=(1.-smoothstep(.52,1.22,grip))+.57*exp(-uv.x*110.)*(.33+.67*grain);
 let damp=(1.-smoothstep(.015,.19,uv.y))*(.43+.55*noise(uv*vec2<f32>(41.,7.)));
 return vec3<f32>(corrosion,clamp(rub,0.,1.),damp);
}
@fragment fn pressureColor(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let w=pressureWear(uv);
 let paint=vec3<f32>(.064,.222,.205)*(.93+.13*noise(uv*16.));
 var c=mix(paint,vec3<f32>(.158,.064,.027),w.x*.95);
 c=mix(c,vec3<f32>(.26,.285,.244),w.y*.56);
 return vec4<f32>(c*(1.-.28*w.z),1.);
}
@fragment fn pressureResponse(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let w=pressureWear(pos.xy/s._textureSize);
 return vec4<f32>(1.,clamp(.43+.27*w.x-.22*w.y-.21*w.z,.14,.78),.18+.59*w.y,1.);
}
fn seatNap(uv:vec2<f32>)->f32{
 let thread=sin(uv.x*590.6)*cos(uv.y*351.86);
 let cord=exp(-abs(abs(uv.x-.5)-.39)*95.);
 return .085*thread+.50*cord*(.70+.30*sin(uv.y*389.56));
}
@fragment fn seatNormal(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let d=1./s._textureSize;
 let n=normalize(vec3<f32>(seatNap(uv-vec2<f32>(d.x,0.))-seatNap(uv+vec2<f32>(d.x,0.)),seatNap(uv-vec2<f32>(0.,d.y))-seatNap(uv+vec2<f32>(0.,d.y)),.72));
 return vec4<f32>(n*.5+.5,1.);
}
@fragment fn seatResponse(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;
 let contact=1.-smoothstep(.27,1.,length((uv-vec2<f32>(.5,.42))/vec2<f32>(.48,.60)));
 return vec4<f32>(1.,.86-.31*contact+.05*noise(uv*21.),0.,1.);
}

// Sweep UVs run around the tube and along its arc length in metres.
fn railFinish(uv:vec2<f32>)->vec3<f32>{
 let draw=noise(vec2<f32>(uv.x*117.,uv.y*7.));
 let patina=noise(uv*vec2<f32>(8.,11.))*.58+noise(uv*vec2<f32>(31.,43.))*.42;
 let oxide=smoothstep(.53,.81,patina)*(.46+.54*draw);
 return vec3<f32>(draw,oxide,.5+.5*cos(uv.x*6.283));
}
@fragment fn railColor(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let w=railFinish(pos.xy/s._textureSize);
 return vec4<f32>(mix(vec3<f32>(.395,.267,.119)*(.89+.17*w.x),vec3<f32>(.115,.104,.065),w.y*.74),1.);
}
@fragment fn railResponse(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let w=railFinish(pos.xy/s._textureSize);
 return vec4<f32>(1.,.28+.13*w.x+.22*w.y-.06*w.z,.87-.37*w.y,1.);
}

fn palmPatch(uv:vec2<f32>)->f32{
 let p=vec2<f32>(fract(uv.x+.12)-.37,fract(uv.y+.16)-.44);
 let q=vec2<f32>(fract(uv.x+.34)-.5,fract(uv.y+.48)-.54);
 return max(exp(-19.*p.x*p.x-14.*p.y*p.y),.74*exp(-60.*q.x*q.x-23.*q.y*q.y));
}
@fragment fn cabinAlloy(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let wear=palmPatch(uv);
 let grain=noise(vec2<f32>(uv.x*19.,uv.y*218.));let tarnish=noise(uv*6.)*noise(uv*19.);
 let c=mix(vec3<f32>(.28,.335,.35),vec3<f32>(.52,.53,.48),wear*.75);
 return vec4<f32>(c*(.91+.11*grain-.12*tarnish),1.);
}
@fragment fn cabinAlloyResponse(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let grain=noise(vec2<f32>(uv.x*19.,uv.y*218.));
 return vec4<f32>(1.,.45-.23*palmPatch(uv)+.057*(grain-.5),.88,1.);
}
@fragment fn gripRubber(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;let grit=noise(uv*161.);let patina=noise(uv*7.)*.13;
 return vec4<f32>(vec3<f32>(.068,.085,.089)*(.82+.24*grit+patina)+.014*palmPatch(uv),1.);
}
@fragment fn gripResponse(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;return vec4<f32>(1.,.77-.30*palmPatch(uv)+.07*(noise(uv*161.)-.5),.018,1.);
}

// Powder-coated cabin fixtures keep bare metal at hand contact and cut edges.
// The surrounding finish has only fine orange peel and a dry satin response.
@fragment fn cabinCoating(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let peel=noise(uv*167.);let grain=hash(pos.xy);
 let c=mix(vec3<f32>(.068,.128,.132),vec3<f32>(.099,.160,.159),.24+.46*peel+.22*grain);
 return vec4<f32>(c,1.);
}
@fragment fn cabinCoatResponse(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let peel=noise(pos.xy/s._textureSize*167.);
 return vec4<f32>(1.,.34+.15*peel,.27,1.);
}
@fragment fn ceilingFelt(@builtin(position) pos:vec4<f32>)->@location(0) vec4<f32>{
 let uv=pos.xy/s._textureSize;let grain=hash(pos.xy);
 let grid=fract(uv*64.)-.5;let pore=1.-smoothstep(.12,.28,length(grid));
 let c=mix(vec3<f32>(.20,.219,.216),vec3<f32>(.30,.310,.294),grain*.62+noise(uv*51.)*.38);
 return vec4<f32>(c*(1.-.48*pore),1.);
}

@fragment fn tidalChart(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let uv=at.xy/s._textureSize;
 let fibers=.03*noise(uv*vec2<f32>(140.,34.))+.025*hash(at.xy);
 let fine=abs(fract(uv*vec2<f32>(96.,24.)+.5)-.5);
 let major=abs(fract(uv*vec2<f32>(16.,4.)+.5)-.5);
 var paper=vec3<f32>(.70,.75,.62)+fibers;
 paper=mix(paper,vec3<f32>(.46,.57,.47),1.-smoothstep(.015,.12,min(fine.x,fine.y)));
 paper=mix(paper,vec3<f32>(.27,.39,.35),1.-smoothstep(.012,.037,min(major.x,major.y)));
 let predicted=.53+.19*sin(uv.x*25.13274-.31);
 paper=mix(paper,vec3<f32>(.19,.30,.42),(1.-smoothstep(.003,.007,abs(uv.y-predicted)))*step(.33,fract(uv.x*100.)));
 let margin=abs(uv.y-.5);
 if(margin>.445){paper=mix(vec3<f32>(.65,.63,.46),vec3<f32>(.09,.13,.13),1.-smoothstep(.06,.125,length(vec2<f32>(fract(uv.x*48.)-.5,(margin-.468)*15.))));}
 return vec4<f32>(paper,1.);
}

// Baked glaze varies with kiln grain and the vertical run of mineral residue.
fn separatorPigment(at:vec2<f32>)->vec2<f32>{
 let uv=at/128.;
 let turn=6.2831853*uv;
 let bend=.13*sin(turn.y)+.06*sin(2.*turn.y+turn.x);
 let x=turn.x+bend;
 let narrow=pow(.5+.5*cos(3.*x+.55*sin(2.*x)),12.);
 let fall=smoothstep(-.85,.71,sin(turn.y+.8*sin(x)));
 let edge=pow(.5+.5*cos(7.*x+.65*sin(x+turn.y)),7.);
 let residue=clamp(narrow*fall+.24*edge*fall,0.,1.);
 let fleck=.50+.27*sin(2.*turn.x+3.*turn.y)+.16*sin(11.*turn.x-9.*turn.y)+.07*sin(34.*turn.x+29.*turn.y);
 return vec2<f32>(residue,fleck);
}
@fragment fn separatorGlaze(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let f=separatorPigment(at.xy);
 let base=mix(vec3<f32>(.315,.369,.327)*(.90+.10*f.y),vec3<f32>(.098,.133,.121),.55*f.x);
 return vec4<f32>(base,1.);
}
@fragment fn separatorResponse(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let f=separatorPigment(at.xy);
 return vec4<f32>(1.,.33+.19*f.x+.05*f.y,.16,1.);
}

// The glazed shell keeps its smooth enamel highlight over a shallow
// hammered substrate. Tile the height field in both axes before taking slopes.
fn separatorRelief(p:vec2<f32>)->f32{
 let uv=fract(p/128.);let t=6.2831853*uv;
 let a=t.x+.10*sin(2.*t.y);let b=t.y+.13*sin(t.x+t.y);
 return .19*sin(4.*a+2.*b)*sin(3.*b-a)+.085*cos(10.*a-3.*b)
  +.060*sin(16.*a+14.*b)*cos(9.*b)+.033*sin(28.*t.x+17.*t.y)
  +.028*cos(18.*t.x-29.*t.y);
}
@fragment fn separatorNormal(@builtin(position) at:vec4<f32>)->@location(0) vec4<f32>{
 let dx=separatorRelief(at.xy+vec2<f32>(1.,0.))-separatorRelief(at.xy-vec2<f32>(1.,0.));
 let dy=separatorRelief(at.xy+vec2<f32>(0.,1.))-separatorRelief(at.xy-vec2<f32>(0.,1.));
 let n=normalize(vec3<f32>(-.55*dx,-.55*dy,1.));
 return vec4<f32>(.5+.5*n,1.);
}
