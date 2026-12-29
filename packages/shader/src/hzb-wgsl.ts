import depthPyramidReduceSource from './depth-pyramid-reduce.wgsl?raw';
import depthPyramidSeedSource from './depth-pyramid-seed.wgsl?raw';
import {
  DEPTH_PYRAMID_SAMPLE_BODY,
  preprocessWgsl,
  stripBindings,
  wgslSection,
} from './hzb-ssr-common-wgsl.js';

// 1. HZB Depth Pyramid (depth-pyramid-{sample,seed,reduce}.wgsl)
// ---------------------------------------------------------------------------

const DEPTH_PYRAMID_VIEW_STRUCT = /* wgsl */ `
struct View {
  temporalProjection : vec4<f32>,
};
`;

const DEPTH_SEED_COMPUTE_BODY = stripBindings(
  preprocessWgsl(depthPyramidSeedSource, { PORTABLE_FRAGMENT: false }),
);

const DEPTH_SEED_COMPUTE_SINGLE_BODY = DEPTH_SEED_COMPUTE_BODY.slice(
  0,
  DEPTH_SEED_COMPUTE_BODY.indexOf('fn evaluate_seed_furthest_multisampled('),
).concat(
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed(',
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed_furthest_multisampled(',
  ),
);

/**
 * Compute HZB depth pyramid seed (`depth_pyramid_seed`, `depth_pyramid_seed_furthest`).
 * Dense bindings: 0=sourceDepth(depth), 1=pyramidOutput(r32float storage), 2=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepth : texture_depth_2d;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var<uniform> view : View;',
  DEPTH_SEED_COMPUTE_SINGLE_BODY,
].join('\n');

const DEPTH_SEED_COMPUTE_MSAA_BODY = [
  wgslSection(DEPTH_SEED_COMPUTE_BODY, 'fn isFinite(', 'fn evaluate_seed('),
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    'fn evaluate_seed_furthest_multisampled(',
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed(',
  ),
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed_furthest_multisampled(',
  ),
].join('\n');

/**
 * Multisampled compute HZB seed (`depth_pyramid_seed_furthest_multisampled`, `depth_pyramid_seed_furthest_resolve_msaa`).
 * Dense bindings: 0=sourceDepthMultisampled, 1=pyramidOutput(r32float storage), 2=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepthMultisampled : texture_depth_multisampled_2d;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var<uniform> view : View;',
  DEPTH_SEED_COMPUTE_MSAA_BODY,
].join('\n');

const DEPTH_SEED_FRAGMENT_BODY = stripBindings(
  preprocessWgsl(depthPyramidSeedSource, { PORTABLE_FRAGMENT: true }),
);

/**
 * Portable WebGL2 / fragment HZB seed (`depth_pyramid_fullscreen`, `depth_pyramid_seed_furthest_fragment`, `depth_pyramid_seed_furthest_padded_fragment`).
 * Dense bindings: 0=sourceDepth(depth), 1=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_FRAGMENT_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepth : texture_depth_2d;',
  '@group(0) @binding(1) var<uniform> view : View;',
  DEPTH_SEED_FRAGMENT_BODY,
].join('\n');

const DEPTH_REDUCE_COMPUTE_RAW = stripBindings(
  preprocessWgsl(depthPyramidReduceSource, { PORTABLE_FRAGMENT: false }),
);

const DEPTH_REDUCE_SINGLE_BODY = DEPTH_REDUCE_COMPUTE_RAW.slice(
  0,
  DEPTH_REDUCE_COMPUTE_RAW.indexOf('var<workgroup> depthTile'),
);

/**
 * Compute HZB depth pyramid reduce (`depth_pyramid_reduce`, `depth_pyramid_reduce_furthest`).
 * Dense bindings: 0=sourcePyramid(f32), 1=pyramidOutput(r32float storage).
 */
export const DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  DEPTH_REDUCE_SINGLE_BODY,
].join('\n');

/**
 * Compute 3-level batched padded HZB reduce (`depth_pyramid_reduce_furthest_batch`).
 * Dense bindings: 0=sourcePyramid, 1=pyramidOutput, 2=pyramidOutput2, 3=pyramidOutput3.
 */
export const DEPTH_PYRAMID_REDUCE_BATCH_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var pyramidOutput2 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(3) var pyramidOutput3 : texture_storage_2d<r32float, write>;',
  DEPTH_REDUCE_COMPUTE_RAW,
].join('\n');

const DEPTH_SEED_COMPUTE_EVAL_HELPERS = DEPTH_SEED_COMPUTE_BODY.slice(
  0,
  DEPTH_SEED_COMPUTE_BODY.indexOf('fn evaluate_seed_furthest_multisampled('),
);

const HZB_LDS_SHARED_HELPERS_WGSL = /* wgsl */ `
var<workgroup> SharedMinDeviceZ : array<f32, 64>;
var<workgroup> SharedMaxDeviceZ : array<f32, 64>;

fn hzbReduceFurthest4(a : f32, b : f32, c : f32, d : f32) -> f32 {
  return max(max(a, b), max(c, d));
}

fn hzbReduceClosest4(a : f32, b : f32, c : f32, d : f32) -> f32 {
  return min(min(a, b), min(c, d));
}
`;

function buildHzbLdsBatchEntryWgsl(opts: {
  readonly entryName: string;
  readonly mipCount: 2 | 3 | 4;
  readonly furthest: boolean;
  readonly sourceSizeDecl: string;
  readonly firstMipExpr: string;
}): string {
  const shared = opts.furthest ? 'SharedMinDeviceZ' : 'SharedMaxDeviceZ';
  const reduceFn = opts.furthest ? 'hzbReduceFurthest4' : 'hzbReduceClosest4';
  const lines: string[] = [
    '@compute @workgroup_size(8, 8, 1)',
    `fn ${opts.entryName}(`,
    '  @builtin(global_invocation_id) id : vec3<u32>,',
    '  @builtin(local_invocation_id) local : vec3<u32>,',
    '  @builtin(local_invocation_index) lane : u32,',
    ') {',
  ];
  if (opts.sourceSizeDecl.length > 0) lines.push(`  ${opts.sourceSizeDecl}`);
  lines.push(
    '  let size0 = textureDimensions(pyramidOutput);',
    '  let clampedId = min(id.xy, size0 - vec2<u32>(1u));',
    `  let d0 = ${opts.firstMipExpr};`,
    `  ${shared}[lane] = d0;`,
    '  if (all(id.xy < size0)) {',
    '    textureStore(pyramidOutput, vec2<i32>(id.xy), vec4<f32>(d0, 0.0, 0.0, 1.0));',
    '  }',
    '  workgroupBarrier();',
    '',
    '  if (all((local.xy & vec2<u32>(1u)) == vec2<u32>(0u))) {',
    `    let r1 = ${reduceFn}(`,
    `      ${shared}[lane],`,
    `      ${shared}[lane + 1u],`,
    `      ${shared}[lane + 8u],`,
    `      ${shared}[lane + 9u],`,
    '    );',
  );
  if (opts.mipCount >= 3) lines.push(`    ${shared}[lane] = r1;`);
  lines.push(
    '    let pixel1 = id.xy >> vec2<u32>(1u);',
    '    if (all(pixel1 < textureDimensions(pyramidOutput1))) {',
    '      textureStore(pyramidOutput1, vec2<i32>(pixel1), vec4<f32>(r1, 0.0, 0.0, 1.0));',
    '    }',
    '  }',
  );
  if (opts.mipCount >= 3) {
    lines.push(
      '  workgroupBarrier();',
      '',
      '  if (all((local.xy & vec2<u32>(3u)) == vec2<u32>(0u))) {',
      `    let r2 = ${reduceFn}(`,
      `      ${shared}[lane],`,
      `      ${shared}[lane + 2u],`,
      `      ${shared}[lane + 16u],`,
      `      ${shared}[lane + 18u],`,
      '    );',
    );
    if (opts.mipCount >= 4) lines.push(`    ${shared}[lane] = r2;`);
    lines.push(
      '    let pixel2 = id.xy >> vec2<u32>(2u);',
      '    if (all(pixel2 < textureDimensions(pyramidOutput2))) {',
      '      textureStore(pyramidOutput2, vec2<i32>(pixel2), vec4<f32>(r2, 0.0, 0.0, 1.0));',
      '    }',
      '  }',
    );
  }
  if (opts.mipCount >= 4) {
    lines.push(
      '  workgroupBarrier();',
      '',
      '  if (lane == 0u) {',
      `    let r3 = ${reduceFn}(`,
      `      ${shared}[0u],`,
      `      ${shared}[4u],`,
      `      ${shared}[32u],`,
      `      ${shared}[36u],`,
      '    );',
      '    let pixel3 = id.xy >> vec2<u32>(3u);',
      '    if (all(pixel3 < textureDimensions(pyramidOutput3))) {',
      '      textureStore(pyramidOutput3, vec2<i32>(pixel3), vec4<f32>(r3, 0.0, 0.0, 1.0));',
      '    }',
      '  }',
    );
  }
  lines.push('}');
  return lines.join('\n');
}

const DEPTH_SEED_BATCH_ENTRIES_WGSL = ([2, 3, 4] as const)
  .flatMap((mipCount) => [
    buildHzbLdsBatchEntryWgsl({
      entryName: `depth_pyramid_seed_furthest_batch${mipCount}`,
      mipCount,
      furthest: true,
      sourceSizeDecl: '',
      firstMipExpr: 'depthPyramidDepthOrEmpty(evaluate_seed_furthest(clampedId, size0))',
    }),
    buildHzbLdsBatchEntryWgsl({
      entryName: `depth_pyramid_seed_closest_batch${mipCount}`,
      mipCount,
      furthest: false,
      sourceSizeDecl: '',
      firstMipExpr: 'depthPyramidDepthOrEmpty(evaluate_seed(clampedId, size0))',
    }),
  ])
  .join('\n\n');

/**
 * UE 5.9 `FHZBBuildCS` 4-mip-per-batch LDS compute HZB seed
 * (`depth_pyramid_seed_{furthest,closest}_batch{2,3,4}`).
 * Dense bindings: 0=sourceDepth(depth), 1=pyramidOutput(mip0), 2=view(uniform),
 * 3=pyramidOutput1(mip1), 4=pyramidOutput2(mip2), 5=pyramidOutput3(mip3).
 */
export const DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepth : texture_depth_2d;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var<uniform> view : View;',
  '@group(0) @binding(3) var pyramidOutput1 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(4) var pyramidOutput2 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(5) var pyramidOutput3 : texture_storage_2d<r32float, write>;',
  DEPTH_SEED_COMPUTE_EVAL_HELPERS,
  HZB_LDS_SHARED_HELPERS_WGSL,
  DEPTH_SEED_BATCH_ENTRIES_WGSL,
].join('\n');

const DEPTH_REDUCE_FOOTPRINT_HELPER = DEPTH_REDUCE_SINGLE_BODY.slice(
  0,
  DEPTH_REDUCE_SINGLE_BODY.indexOf('@compute @workgroup_size(8, 8, 1)'),
);

const DEPTH_REDUCE_BATCH4_ENTRIES_WGSL = ([2, 3, 4] as const)
  .flatMap((mipCount) => [
    buildHzbLdsBatchEntryWgsl({
      entryName: `depth_pyramid_reduce_furthest_batch${mipCount}`,
      mipCount,
      furthest: true,
      sourceSizeDecl: 'let sourceSize = textureDimensions(sourcePyramid, 0);',
      firstMipExpr: 'reduceDepthPyramidFootprint(clampedId, sourceSize, size0, true)',
    }),
    buildHzbLdsBatchEntryWgsl({
      entryName: `depth_pyramid_reduce_closest_batch${mipCount}`,
      mipCount,
      furthest: false,
      sourceSizeDecl: 'let sourceSize = textureDimensions(sourcePyramid, 0);',
      firstMipExpr: 'reduceDepthPyramidFootprint(clampedId, sourceSize, size0, false)',
    }),
  ])
  .join('\n\n');

/**
 * UE 5.9 `FHZBBuildCS` 4-mip-per-batch LDS compute HZB reduce
 * (`depth_pyramid_reduce_{furthest,closest}_batch{2,3,4}`).
 * Dense bindings: 0=sourcePyramid(f32), 1=pyramidOutput(mip+0),
 * 2=pyramidOutput1(mip+1), 3=pyramidOutput2(mip+2), 4=pyramidOutput3(mip+3).
 */
export const DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var pyramidOutput1 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(3) var pyramidOutput2 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(4) var pyramidOutput3 : texture_storage_2d<r32float, write>;',
  DEPTH_REDUCE_FOOTPRINT_HELPER,
  HZB_LDS_SHARED_HELPERS_WGSL,
  DEPTH_REDUCE_BATCH4_ENTRIES_WGSL,
].join('\n');

const DEPTH_REDUCE_FRAGMENT_BODY = stripBindings(
  preprocessWgsl(depthPyramidReduceSource, { PORTABLE_FRAGMENT: true }),
);

/**
 * Portable WebGL2 / fragment HZB reduce (`depth_pyramid_fullscreen`, `depth_pyramid_reduce_furthest_fragment`).
 * Dense bindings: 0=sourcePyramid(f32).
 */
export const DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  DEPTH_REDUCE_FRAGMENT_BODY,
].join('\n');

// ---------------------------------------------------------------------------
