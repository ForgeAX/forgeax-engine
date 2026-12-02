#define_import_path tide_gate::spillway
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let p=input.positionWS;
 let along=p.x*.83+p.z*.54;
 let t=input.frameTime;
 let flute=sin(along*21.4+cos(along*5.+p.y*.65+t*3.)*.81);
 let drops=sin(along*72.+p.y*1.44+t*8.3)*sin(along*12.3-p.y*2.52-t*12.);
 let foam=smoothstep(.25,.94,flute*.63+drops*.46);
 let n=normalize(input.vertexNormalWS+vec3<f32>(flute*.14,drops*.08,-flute*.06));
 let water=mix(material.flowColor.rgb,vec3<f32>(.46,.76,.76),foam*.83);
 return SurfaceData(water,n,.13,.13+.22*foam,vec3<f32>(.025,.09,.088)*foam,1.,1.,0.,0.);
}
