import { mipDimension } from '@forgeax/engine-types';

type ColorExtent = { readonly width: number; readonly height: number };

export function ssrColorExtent(scene: ColorExtent): ColorExtent {
  return { width: mipDimension(scene.width, 1), height: mipDimension(scene.height, 1) };
}

/** Both color producers fill their target. Clamp screen samples to the centers of its edge texels. */
export function writeFullSsrColorViewport(
  output: DataView,
  byteOffset: number,
  width: number,
  height: number,
): void {
  output.setFloat32(byteOffset, 1, true);
  output.setFloat32(byteOffset + 4, 1, true);
  output.setFloat32(byteOffset + 8, 0, true);
  output.setFloat32(byteOffset + 12, 0, true);
  output.setFloat32(byteOffset + 16, 0.5 / width, true);
  output.setFloat32(byteOffset + 20, 0.5 / height, true);
  output.setFloat32(byteOffset + 24, (width - 0.5) / width, true);
  output.setFloat32(byteOffset + 28, (height - 0.5) / height, true);
}

export const SSR_SCENE_COLOR_HISTORY_PROGRAM = {
  name: 'forgeax.ssr-scene-color-history',
  kind: 'fullscreen' as const,
  source: `
struct VertexOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@group(1) @binding(0) var scene: texture_2d<f32>;
@group(1) @binding(1) var sceneSampler: sampler;
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  let position = positions[index];
  return VertexOutput(vec4<f32>(position, 0.0, 1.0), position * vec2<f32>(0.5, -0.5) + 0.5);
}
@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  return textureSampleLevel(scene, sceneSampler, input.uv, 0.0);
}`,
  reads: ['input'] as const,
};

export const SSR_HIT_COLOR_DOWNSAMPLE_PROGRAM = {
  ...SSR_SCENE_COLOR_HISTORY_PROGRAM,
  name: 'forgeax.ssr-hit-color-downsample',
};
