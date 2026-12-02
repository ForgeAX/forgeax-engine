#define_import_path tide_gate::sample_inlet
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let uv=input.uv0;
 let phase=input.frameTime;
 let band=floor(uv.y*.5);
 let v=uv.y-band*2.;
 let tau=6.2831853;
 let wave=sin(tau*uv.x*3.+1.14*sin(4.*v-phase*6.3)-v*7.);
 let ripple=sin(31.*v-phase*13.+wave*.64);
 let n=normalize(input.vertexNormalWS+input.tangentWS.xyz*(.065*wave+.043*ripple));
 let fresnel=pow(1.-clamp(abs(dot(n,normalize(input.viewDirectionWS))),0.,1.),2.8);
 var alpha=.11+.40*fresnel+.12*smoothstep(.70,1.,wave);
 var sheen=.17+.37*fresnel;
 if(band==1.){
  let pulse=.5+.5*sin(tau*(v*1.95-phase*2.6)+.6*wave);
  alpha=(1.-smoothstep(.62,1.,v))*(.15+.48*pulse);
  sheen=.42+.34*pulse;
 }else if(band==2.){
  let wet=(1.-smoothstep(.21,.52,abs(v-.52)))*(1.-smoothstep(.32,.5,abs(uv.x-.5)));
  alpha=.32*wet;sheen=.085;
 }else if(band>=3.){
  let offset=dot(input.positionWS.xz,vec2<f32>(2.7,-1.7));
  let moving=fract(phase*3.7+offset);
  alpha=.79*(1.-smoothstep(.041,.129,abs(v-moving)));
  sheen=.76;
 }
 let color=mix(material.waterTint.rgb,vec3<f32>(.60,.76,.78),sheen);
 return SurfaceData(color,n,.04,.075+.06*(1.-fresnel),color*.022,1.,alpha,0.,.91);
}
