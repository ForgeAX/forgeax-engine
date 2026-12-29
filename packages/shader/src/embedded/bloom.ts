import bloomComposite from '../bloom-composite.wgsl?raw';
import bloomFilter from '../bloom-filter.wgsl?raw';
import bloomHorizontal from '../bloom-horizontal.wgsl?raw';
import bloomPrefilter from '../bloom-prefilter.wgsl?raw';
import bloomVertical from '../bloom-vertical.wgsl?raw';

export const BLOOM_PREFILTER_WGSL = bloomPrefilter;
export const BLOOM_FILTER_WGSL = /*#__PURE__*/ (() =>
  bloomFilter.replace(/^#define_import_path[^\n]*\n/, ''))();
export const BLOOM_HORIZONTAL_WGSL = bloomHorizontal;
export const BLOOM_VERTICAL_WGSL = bloomVertical;
export const BLOOM_COMPOSITE_WGSL = bloomComposite;

const BLOOM_DOWNSAMPLE_TILE_SIZE = 8;

/** Single-dispatch compute box-reduction pyramid for standard compute bloom (`reduce_bloom`). */
export function buildBloomDownsampleWgsl(levelCount: number): string {
  const levels = Array.from({ length: Math.max(1, levelCount | 0) }, (_, i) => i + 1);
  return /* wgsl */ `
@group(0) @binding(0) var scene: texture_2d<f32>;
${levels.map((level) => `@group(0) @binding(${level}) var level${level}: texture_storage_2d<rgba16float, write>;`).join('\n')}
var<workgroup> tile: array<vec4<f32>, 64>;

fn bloomMipPrecision(value: vec4<f32>) -> vec4<f32> {
  const stepsPerUnit = 16777216.0;
  let subnormal = round(value * stepsPerUnit) / stepsPerUnit;
  return select(quantizeToF16(value), subnormal, abs(value) < vec4<f32>(1.0 / 16384.0));
}

@compute @workgroup_size(8, 8)
fn reduce_bloom(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  if (all(id.xy < textureDimensions(level1))) {
    let p = vec2<i32>(id.xy * 2u);
    let edge = vec2<i32>(textureDimensions(scene)) - 1;
    let color = (textureLoad(scene, p, 0) +
      textureLoad(scene, min(p + vec2<i32>(1, 0), edge), 0) +
      textureLoad(scene, min(p + vec2<i32>(0, 1), edge), 0) +
      textureLoad(scene, min(p + 1, edge), 0)) * 0.25;
    let stored = bloomMipPrecision(color);
    tile[lane] = stored;
    textureStore(level1, vec2<i32>(id.xy), stored);
  }
${levels
  .slice(1)
  .map((level) => {
    const size = 2 ** (level - 1);
    const priorSize = size >> 1;
    return /* wgsl */ `
  workgroupBarrier();
  if (all(local.xy % ${size}u == vec2<u32>(0u))) {
    let pixel = id.xy / ${size}u;
    if (all(pixel < textureDimensions(level${level}))) {
      let prior = textureDimensions(level${level - 1});
      let x = select(0u, ${priorSize}u, pixel.x * 2u + 1u < prior.x);
      let y = select(0u, ${BLOOM_DOWNSAMPLE_TILE_SIZE * priorSize}u, pixel.y * 2u + 1u < prior.y);
      let color = (tile[lane] + tile[lane + x] + tile[lane + y] + tile[lane + x + y]) * 0.25;
      let stored = bloomMipPrecision(color);
      ${level === levels.length ? '' : 'tile[lane] = stored;'}
      textureStore(level${level}, vec2<i32>(pixel), stored);
    }
  }`;
  })
  .join('\n')}
}
`;
}

export const BLOOM_DOWNSAMPLE_4_WGSL = /*#__PURE__*/ buildBloomDownsampleWgsl(4);
