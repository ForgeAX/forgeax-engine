__FX_RTPL_0__struct Instance { inverse:mat4x4f, ids:vec4u, field:vec4u, origin:vec4f, extent:vec4f, error:vec4f }
__FX_RTPL_1____FX_RTPL_2__
fn sdfInstanceAt(row:u32) -> Instance {
 let raw=instances[row].words;
 return Instance(mat4x4f(bitcast<vec4f>(raw[0]),bitcast<vec4f>(raw[1]),bitcast<vec4f>(raw[2]),bitcast<vec4f>(raw[3])),
  raw[4],raw[5],bitcast<vec4f>(raw[6]),bitcast<vec4f>(raw[7]),bitcast<vec4f>(raw[8]));
}
