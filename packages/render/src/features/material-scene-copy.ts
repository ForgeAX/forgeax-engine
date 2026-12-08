export const COPY_PROGRAM = 'forgeax.material-scene-copy';
export const COPY_SOURCE = /* wgsl */ `
struct Output { @builtin(position) position: vec4<f32> };
@group(1) @binding(0) var scene: texture_2d<f32>;
@group(1) @binding(1) var sceneSampler: sampler;
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> Output {
  let xy = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return Output(vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0));
}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  return textureLoad(scene, vec2<i32>(input.position.xy), 0);
}`;
