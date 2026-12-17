#define_import_path tide_gate::cutwater_finish
struct Settings { _textureSize: vec2<f32> };
@group(0) @binding(0) var<uniform> s: Settings;
fn aggregate(cell:vec2<f32>)->f32 {
 let p=fract(cell.xyx*vec3<f32>(.1031,.11369,.13787));
 let q=p+dot(p,p.yzx+19.19);
 return fract((q.x+q.y)*q.z);
}
fn field(uv:vec2<f32>,density:vec2<f32>)->f32 {
 let samplePos=fract(uv)*density;
 let cell=floor(samplePos);
 let next=cell+1.-density*floor((cell+1.)/density);
 let f=fract(samplePos);let w=f*f*(3.-2.*f);
 return mix(mix(aggregate(cell),aggregate(vec2<f32>(next.x,cell.y)),w.x),
            mix(aggregate(vec2<f32>(cell.x,next.y)),aggregate(next),w.x),w.y);
}
// Each channel has its own physical scale: immersion, salt and upper-wall runoff.
fn deposits(uv:vec2<f32>)->vec3<f32> {
 let h=uv.y*7.7-1.75;
 let stone=field(uv,vec2<f32>(9.,12.));
 let trickle=field(uv+vec2<f32>(.21,.03),vec2<f32>(35.,3.));
 let level=.84+.27*stone+.12*trickle;
 let pores=field(uv,vec2<f32>(164.,202.));
 let oldRim=level+.24+.19*field(uv,vec2<f32>(16.,8.));
 let soaked=1.-smoothstep(level-.46,level+.15,h);
 let fresh=(1.-smoothstep(.022,.15,abs(h-level)))*smoothstep(.24,.66,stone+.25*trickle);
 let scale=(1.-smoothstep(.025,.12,abs(h-oldRim)))*smoothstep(.38,.71,.67*stone+.33*pores);
 let salt=max(fresh,scale*.85);
 let streak=smoothstep(.51,.89,trickle)*smoothstep(1.,1.85,h)*(1.-smoothstep(4.25,5.38,h));
 // Seepage fans originate immediately below the recessed construction lifts.
 let yBelow=min(select(8.,1.36-h,h<1.36),min(select(8.,2.77-h,h<2.77),select(8.,4.22-h,h<4.22)));
 let weep=(1.-smoothstep(.02,.61,yBelow))*smoothstep(.47,.81,trickle)*smoothstep(.28,.56,stone);
 return vec3<f32>(soaked,salt,max(streak*.78,weep));
}
fn formSurface(uv:vec2<f32>)->vec3<f32> {
 let h=uv.y*7.7-1.75;
 let lift=select(select(0.,1.,h>1.36),select(2.,3.,h>4.22),h>2.77);
 let board=fract(uv.x*4.+.37*lift);
 let boardJoint=1.-smoothstep(.004,.026,min(board,1.-board));
 let liftDist=min(abs(h-1.36),min(abs(h-2.77),abs(h-4.22)));
 let joint=max(1.-smoothstep(.009,.040,liftDist),boardJoint*.67);
 let grit=field(uv,vec2<f32>(280.,394.));
 let aggregate=field(uv+vec2<f32>(.34,.19),vec2<f32>(91.,145.));
 let voids=smoothstep(.72,.88,.68*aggregate+.32*grit);
 return vec3<f32>(joint,grit,voids);
}
fn relief(uv:vec2<f32>)->f32 {
 let imprint=formSurface(uv);
 return imprint.y*.24-imprint.x*.52-imprint.z*.35;
}
@fragment fn concreteColor(@builtin(position) p:vec4<f32>)->@location(0) vec4<f32> {
 let uv=p.xy/s._textureSize;let d=deposits(uv);
 let batch=field(uv,vec2<f32>(5.,8.));
 let f=formSurface(uv);let sand=f.y;
 let stone=mix(vec3<f32>(.14,.158,.153),vec3<f32>(.36,.33,.271),.66*batch+.34*sand);
 let damp=mix(stone,vec3<f32>(.039,.064,.053)*(.66+.55*batch),d.x);
 let mineral=mix(damp,vec3<f32>(.51,.462,.327),d.y*.78);
 let color=mix(mineral,vec3<f32>(.145,.088,.055),d.z*.77);
 return vec4<f32>(color*(.97+.16*sand-.27*f.x-.35*f.z),1.);
}
@fragment fn concreteResponse(@builtin(position) p:vec4<f32>)->@location(0) vec4<f32> {
 let uv=p.xy/s._textureSize;let d=deposits(uv);
 return vec4<f32>(1.,clamp(.79+.08*field(uv,vec2<f32>(64.,77.))-.43*d.x-.12*d.z+.07*d.y,.28,.95),0.,1.);
}
@fragment fn concreteNormal(@builtin(position) p:vec4<f32>)->@location(0) vec4<f32> {
 let uv=p.xy/s._textureSize;let texel=1./s._textureSize;
 let dx=relief(uv+vec2<f32>(texel.x,0.))-relief(uv-vec2<f32>(texel.x,0.));
 let dy=relief(uv+vec2<f32>(0.,texel.y))-relief(uv-vec2<f32>(0.,texel.y));
 return vec4<f32>(normalize(vec3<f32>(-dx,-dy,1.))*.5+.5,1.);
}
