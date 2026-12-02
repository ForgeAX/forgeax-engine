#define_import_path tide_gate::laminated_glass
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn evaluate_surface(input:SurfaceInput)->SurfaceData{
 let uv=clamp(input.uv0,vec2<f32>(0.),vec2<f32>(1.));
 let margin=min(uv,vec2<f32>(1.)-uv);
 let p=input.positionWS;
 let px=dpdx(p);
 let py=dpdy(p);
 let ux=dpdx(input.uv0);
 let uy=dpdy(input.uv0);
 // Convert distance to each UV boundary into metres on its surface.
 // The curved windscreen and the narrow sidelights have different UV spans.
 let area=length(cross(px,py));
 let scale=vec2<f32>(area)/max(vec2<f32>(length(ux.x*py-uy.x*px),length(ux.y*py-uy.y*px)),vec2<f32>(1e-9));
 let edge=min(margin.x*scale.x,margin.y*scale.y);
 let n=normalize(input.vertexNormalWS);
 let an=abs(n);
 let plane=select(select(p.xy,p.zy,an.x>an.z),p.xz,an.y>max(an.x,an.z));
 // Curved roof lights have a wider solar border than the clear side lights.
 // Its stable physical pitch and filtered area keep distant panes quiet.
 let overhead=smoothstep(.67,.86,an.y);
 let pitch=mix(.006,.014,overhead);
 let border=mix(.023,.060,overhead);
 let cell=plane/pitch;
 let footprint=max(fwidth(cell.x),fwidth(cell.y));
 let stagger=vec2<f32>(.5*(floor(cell.y)-2.*floor(cell.y*.5)),0.);
 let radial=length(fract(cell+stagger)-vec2<f32>(.5));
 let radius=.37*(1.-smoothstep(.24*border,border,edge));
 let feather=clamp(footprint*.45,.025,.24);
 let dots=mix(1.-smoothstep(radius-feather,radius+feather,radial),
              3.14159*radius*radius,smoothstep(.50,1.25,footprint));
 let frit=max(1.-smoothstep(.13*border,.30*border,edge),dots*(1.-smoothstep(.81*border,border,edge)));
 let facing=abs(dot(n,normalize(input.viewDirectionWS)));
 let rim=pow(1.-clamp(facing,0.,1.),3.5);
 let laminate=1.-smoothstep(.001,.004,edge);
 let glassTint=mix(vec3<f32>(.15,.36,.40),vec3<f32>(.38,.59,.62),rim);
 let color=mix(glassTint,vec3<f32>(.047,.088,.092),frit);
 let alpha=mix(.105+.40*rim+.16*laminate,.72,frit);
 return SurfaceData(color,n,0.,mix(.09,.35,frit),glassTint*(.014+.068*rim+.13*laminate),1.,alpha,0.,.92);
}
