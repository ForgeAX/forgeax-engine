#define_import_path vc_ue5::lakeshore
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn stoneHash(p:vec2f) -> f32 {
    var p3=fract(vec3f(p.xyx)*vec3f(.1031,.1030,.0973));
    p3+=dot(p3,p3.yzx+33.33);
    return fract((p3.x+p3.y)*p3.z);
}
fn bankNoise(p:vec2f) -> f32 {
    let i=floor(p);
    let f=fract(p);
    let t=f*f*(3.0-2.0*f);
    return mix(mix(stoneHash(i),stoneHash(i+vec2f(1,0)),t.x),
               mix(stoneHash(i+vec2f(0,1)),stoneHash(i+vec2f(1,1)),t.x),t.y);
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
    let p=input.positionOS;
    let n=normalize(input.vertexNormalWS);
    let mottling=bankNoise(p.xz*.32)*.42+bankNoise(p.zx*1.4)*.33+bankNoise(p.xz*4.7)*.25;
    let outcrop=bankNoise(p.xz*.082);
    let sand=mix(vec3f(.19,.151,.103),vec3f(.66,.615,.485),mottling);
    let stone=mix(vec3f(.072,.076,.071),vec3f(.355,.345,.302),mottling);
    let grass=mix(vec3f(.026,.059,.027),vec3f(.205,.252,.084),outcrop)*(.55+mottling);
    let slope=1.0-smoothstep(.62,.93,n.y);
    let bank=mix(sand,grass,smoothstep(-1.25,.55,p.y+outcrop*1.3-.6));
    let base=mix(bank,stone,max(slope,smoothstep(.63,.84,outcrop+.13*mottling)));
    let wet=1.0-smoothstep(-1.6,-.92,p.y);
    return SurfaceData(base*(1.0-.23*wet),n,0.0,.91-.32*wet,vec3f(0),1.0,1.0,0.0,0.0);
}
