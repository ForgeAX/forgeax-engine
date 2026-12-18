@group(0) @binding(__FX_RTPL_0__) var palette: texture_2d<u32>;
fn loadVector(i:u32) -> vec3f {
 let width=textureDimensions(palette).x;
 return bitcast<vec4f>(textureLoad(palette,vec2i(i32(i%width),i32(i/width)),0)).xyz;
}
fn loadNode(i:u32) -> ControlNode {return ControlNode(__FX_RTPL_1__);}