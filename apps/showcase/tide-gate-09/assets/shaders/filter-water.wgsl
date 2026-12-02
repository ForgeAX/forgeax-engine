#define_import_path tide_gate::filter_water
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let p=input.positionWS.xz;
 let t=input.frameTime;
 // Long gravity waves carry shorter capillary waves. Their slopes change
 // the reflected light while pigment stays with the bed.
 let phase=dot(p,vec2<f32>(3.7,5.3))-t*1.52;
 let swell=sin(phase+.52*sin(dot(p,vec2<f32>(1.8,-2.4))+t*.67));
 let eddy=sin(dot(p,vec2<f32>(-7.4,3.6))+swell*.83+t*2.03);
 let capillary=sin(dot(p,vec2<f32>(12.8,16.2))+1.37*eddy-t*3.06);
 let cover=.5+.5*sin(dot(p,vec2<f32>(1.3,-1.07))+swell*.84);
 let flow=input.uv0;
 let dist=length(flow);
 let wave=cos(22.*dist-5.4*t+.45*eddy)*exp(-2.25*dist);
 let direction=flow/(dist+.045);
 let crossSlope=normalize(input.tangentWS.xyz)*direction.x+normalize(cross(input.vertexNormalWS,input.tangentWS.xyz))*input.tangentWS.w*direction.y;
 let normal=normalize(input.vertexNormalWS+.19*wave*crossSlope+vec3<f32>(.061*swell-.048*eddy,0.,.047*eddy+.029*cover*capillary));
 let tint=material.bedTint.rgb*(.69+.09*swell+.07*cover);
 // The sky and roof are visible at grazing angles between the channel walls.
 let grazing=pow(1.-clamp(dot(normal,normalize(input.viewDirectionWS)),0.,1.),3.);
 let ripple=.5+.5*dot(normalize(vec2<f32>(.56,.83)),normal.xz)*5.;
 let ceiling=mix(vec3<f32>(.031,.087,.082),vec3<f32>(.16,.245,.258),clamp(ripple,0.,1.));
 return SurfaceData(tint,normal,.20,.12+.07*cover,ceiling*(.12+.68*grazing),1.,1.,0.,0.);
}
