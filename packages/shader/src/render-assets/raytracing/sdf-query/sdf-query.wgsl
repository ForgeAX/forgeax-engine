
@group(0) @binding(0) var<storage,read> instances: array<RawInstance>;
@group(0) @binding(1) var<storage,read> fields: array<u32>;
@group(0) @binding(2) var<storage,read> rays: array<Ray>;
@group(0) @binding(3) var<storage,read_write> hits: array<SdfHit>;
@group(0) @binding(4) var<uniform> settings: vec4u;
__FX_RTPL_0__
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u){
 if(gid.x<arrayLength(&rays)){hits[gid.x]=traceSdf(rays[gid.x],settings.x,settings.y,settings.z==1u);}
}
