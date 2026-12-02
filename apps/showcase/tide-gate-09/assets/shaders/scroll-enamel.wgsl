#define_import_path tide_gate::scroll_enamel
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

// Wrap the sand mold pattern once around the volute. The axial coordinate is
// measured from the split so opposite sides of the joint stain independently.
fn sand_hash(cell:vec2<f32>,period:f32)->f32{
 let c=vec2<f32>(cell.x-period*floor(cell.x/period),cell.y);
 let h=fract(c.xyx*vec3<f32>(.1031,.11369,.13787));
 let k=h+dot(h,h.yzx+19.19);
 return fract((k.x+k.y)*k.z);
}
fn cast_field(q:vec2<f32>,density:vec2<f32>)->vec3<f32>{
 let v=q*density;let c=floor(v);let f=fract(v);
 let w=f*f*(3.-2.*f);let dw=6.*f*(1.-f);
 let a=sand_hash(c,density.x);let b=sand_hash(c+vec2<f32>(1.,0.),density.x);
 let d=sand_hash(c+vec2<f32>(0.,1.),density.x);let e=sand_hash(c+vec2<f32>(1.),density.x);
 return vec3<f32>(mix(mix(a,b,w.x),mix(d,e,w.x),w.y),
  mix(b-a,e-d,w.y)*dw.x,mix(d-a,e-b,w.x)*dw.y);
}
fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let p=input.positionOS;let r=max(length(p.xy),.01);
 let angle=atan2(p.y,p.x);let uv=vec2<f32>(angle*.15915494+.5,p.z+.55);
 let mold=cast_field(uv+vec2<f32>(.178,.37),vec2<f32>(83.,12.));
 let grain=cast_field(uv,vec2<f32>(307.,43.));
 let mottling=cast_field(uv+vec2<f32>(.033,.18),vec2<f32>(15.,3.)).x;
 let fade=1.-smoothstep(.002,.025,max(input.uvFootprint0.x,input.uvFootprint0.y));
 let n=normalize(input.vertexNormalWS);
 let around=normalize(input.objectToWorld*vec3<f32>(-p.y/r,p.x/r,0.));
 let axial=normalize(input.objectToWorld*vec3<f32>(0.,0.,1.));
 let bump=around*(grain.y*.034+mold.y*.014)+axial*(grain.z*.033+mold.z*.014);
 let normal=normalize(n-(bump-n*dot(n,bump))*fade);
 let upper=smoothstep(-.84,.88,p.y/r);
 let joint=(1.-smoothstep(.065,.21,abs(p.z)))*(.24+.67*(1.-upper));
 let run=cast_field(vec2<f32>(p.z+.3,p.y*.095+p.x*.27),vec2<f32>(32.,4.)).x;
 let stained=joint*(.32+.68*run)+.22*(1.-upper)*smoothstep(.53,.82,run);
 let pigment=mix(vec3<f32>(.0068,.026,.021),vec3<f32>(.014,.044,.036),
  clamp(.22+.43*upper+.22*mottling+.08*mold.x,0.,1.));
 let enamel=mix(pigment,vec3<f32>(.005,.013,.011),clamp(stained,0.,.70));
 // The inspection side carries the impeller rotation mark in old ivory paint.
 let arc=atan2(sin(angle-2.70),cos(angle-2.70))*1.24;
 let cross=p.z+.267;
 let stem=min(min(arc+.245,.094-arc),.020-abs(cross));
 let head=min(min(arc-.064,.229-arc),(.229-arc)*.46-abs(cross));
 let ink=smoothstep(-.006,.008,max(stem,head))*(.56+.31*smoothstep(.26,.68,grain.x));
 let color=mix(enamel,vec3<f32>(.153,.129,.080),ink);
 let rough=mix(.483+.061*mold.x+.045*grain.x+.065*stained,.59,ink);
 return SurfaceData(color,normal,mix(.26,.09,ink),rough,vec3<f32>(0.),1.,1.,0.,0.);
}
