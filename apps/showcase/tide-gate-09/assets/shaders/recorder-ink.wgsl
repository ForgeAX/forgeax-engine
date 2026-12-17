#define_import_path tide_gate::recorder_ink
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

// Paper leaving the fixed pen carries ink. Ahead of the nib only the printed
// prediction and grid are visible. The return passes behind the enclosed drum.
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let n=normalize(input.vertexNormalWS);
 let beyondNib=dot(n,material.nibTangent.xyz)<0.;
#ifdef SURFACE_COVERAGE_DEFERRED
 let coverage=select(1.,0.,beyondNib);
#else
 if(beyondNib){discard;}
 let coverage=1.;
#endif
 return SurfaceData(vec3<f32>(.28,.033,.013),n,.0,.67,vec3<f32>(0.),1.,coverage,.5,0.);
}
