// Occlusion test on the kernel render graph: one compute pass that asks, for every instance-row
// slot of the frame's main opaque draw list, whether the row's world bounds lie wholly behind
// the depth pyramid built in the previous frame.
//
// The verdicts land in an RGBA8 texture, one texel per slot in row-major order:
//   R = 128 or more when the row may be visible, less when it is occluded; the low bits
//       hold the pyramid level the test read
//   G, B = the row index, low and high byte
//   A = 0 past the end of the list, else OCCLUSION_VERDICT_BASE plus the reason code
//
// A row is reported occluded only when the nearest depth of its bounds is farther than the
// farthest depth of every pyramid texel its screen rectangle touches. Bounds that reach the near
// plane, rows the bounds buffer does not hold, and slots beyond the verdict capacity count as
// visible.
//
// With `draw`, the same pass also compacts the rows it found visible into the executor's
// visible-row buffer, per occluded draw, and counts them into that draw's indirect arguments;
// the main opaque list is then drawn from those. The test reads last frame's depth, so on its
// own it would miss an object that comes into view. A second feature therefore retests, after
// the opaque pass, every row the first test rejected against a pyramid of the depth that pass
// just drew, and the pipeline's retest pass draws what that uncovers in the same frame.
//
// This is an accelerator and is not registered by default. It holds the verdict texture and, in
// the executor, 32 bytes per scene row, plus the occluded draws' buffers with `draw`.

import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_R32_FLOAT, TEXTURE_FORMAT_RGBA8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, TextureId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  DEPTH_PYRAMID_MAX_LEVELS,
  type DepthPyramidKernelFeatureHandle,
} from './depth-pyramid-feature.js';

/** Texels per verdict row. */
export const OCCLUSION_VERDICT_WIDTH = 256;
const GROUP = 64;
// COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING
const VERDICT_USAGE = 0x01 | 0x04 | 0x08;

/**
 * The test itself. Expects `u.view_proj`, `t_pyramid` and `struct Aabb { lo, hi }` in scope.
 * Exported so a device test can run the same text in its own pass and read its internals.
 */
export const OCCLUSION_VISIBLE_WGSL = /* wgsl */ `// Why the last call of visible() answered as it did: one of the OCCLUSION_VERDICT_* codes.
var<private> why: f32 = 0.0;
// The pyramid level the last call of visible() read, when it read one.
var<private> read_level: f32 = 0.0;
// What the last call of visible() compared: nearest depth of the bounds and farthest depth
// loaded, and the texel rectangle it loaded (first.xy, end.xy).
var<private> seen_depths: vec2<f32> = vec2<f32>(0.0);
var<private> seen_rect: vec4<i32> = vec4<i32>(0);

// 1 when the bounds may be visible, 0 when every point of them is behind the pyramid.
fn visible(box: Aabb) -> f32 {
  read_level = 0.0;
  var lo = vec3<f32>(1e30);
  var hi = vec3<f32>(-1e30);
  for (var corner = 0u; corner < 8u; corner++) {
    let pick = vec3<f32>(f32(corner & 1u), f32((corner >> 1u) & 1u), f32((corner >> 2u) & 1u));
    let clip = u.view_proj * vec4<f32>(mix(box.lo.xyz, box.hi.xyz, pick), 1.0);
    // At or behind the near plane (Reverse-Z: clip.z >= clip.w) the projection is not a rectangle.
    if (clip.w <= 1e-4 || clip.z >= clip.w) { why = 3.0; return 1.0; }
    let ndc = clip.xyz / clip.w;
    lo = min(lo, ndc);
    hi = max(hi, ndc);
  }
  let uv_lo = clamp(vec2<f32>(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_hi = clamp(vec2<f32>(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let levels = i32(textureNumLevels(t_pyramid));
  let finest = vec2<i32>(textureDimensions(t_pyramid, 0));
  let extent = (uv_hi - uv_lo) * vec2<f32>(finest);
  // The level at which the rectangle is at most one texel wide, so it touches at most 2 x 2.
  let level = clamp(i32(ceil(log2(max(max(extent.x, extent.y), 1.0)))), 0, levels - 1);
  // The level size by the mip rule, from level 0. Asking textureDimensions for a level that
  // differs between invocations returned the first invocation's size for all of them on
  // Lavapipe, which put the rectangle on the wrong texels.
  let size = max(finest >> vec2<u32>(u32(level)), vec2<i32>(1));
  let last = size - vec2<i32>(1);
  let first = min(vec2<i32>(uv_lo * vec2<f32>(size)), last);
  let end = min(vec2<i32>(uv_hi * vec2<f32>(size)), last);
  // A rectangle wider than the coarsest level resolves is not decided here.
  read_level = f32(level);
  if (any((end - first) > vec2<i32>(3))) { why = 4.0; return 1.0; }
  var farthest = 1.0;
  for (var y = first.y; y <= end.y; y++) {
    for (var x = first.x; x <= end.x; x++) {
      farthest = min(farthest, textureLoad(t_pyramid, vec2<i32>(x, y), level).r);
    }
  }
  seen_depths = vec2<f32>(hi.z, farthest);
  seen_rect = vec4<i32>(first, end);
  why = select(2.0, 1.0, hi.z < farthest);
  return select(1.0, 0.0, hi.z < farthest);
}
`;

function cullWgsl(mode: 'test' | 'draw' | 'retest'): string {
  const draw = mode !== 'test';
  return /* wgsl */ `
struct Cull {
  // The view-projection the pyramid's depth was drawn with.
  view_proj: mat4x4<f32>,
  // x: verdict width, y: verdict capacity in slots
  verdict: vec4<f32>,
};
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds {
  // x: candidate slot base, y: candidate slot count, z: rows held,
  // w: argument record that counts rejected rows (0xffffffff: none)
  header: vec4<u32>,
  rows: array<Aabb>,
};
@group(0) @binding(0) var<uniform> u: Cull;
@group(0) @binding(1) var t_pyramid: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> s_bounds: Bounds;
@group(0) @binding(3) var<storage, read> s_rows: array<u32>;
${
  mode === 'retest'
    ? '@group(0) @binding(4) var t_first: texture_2d<f32>;'
    : '@group(0) @binding(4) var t_verdict: texture_storage_2d<rgba8unorm, write>;'
}
${
  draw
    ? `struct DrawArgs {
  index_count: u32,
  instance_count: atomic<u32>,
  first_index: u32,
  base_vertex: u32,
  first_instance: u32,
};
@group(0) @binding(5) var<storage, read_write> s_args: array<DrawArgs>;
@group(0) @binding(6) var<storage, read> s_slot_draw: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_visible: array<u32>;`
    : ''
}

${OCCLUSION_VISIBLE_WGSL}
${
  mode === 'retest'
    ? `// Rows the first test rejected, against the depth the first pass drew.
@compute @workgroup_size(${GROUP})
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= u32(u.verdict.y) || slot >= s_bounds.header.y) { return; }
  let width = u32(u.verdict.x);
  if (textureLoad(t_first, vec2<i32>(i32(slot % width), i32(slot / width)), 0).r > 0.5) { return; }
  let target_draw = s_slot_draw[slot];
  let row = s_rows[s_bounds.header.x + slot];
  if (target_draw == 0xffffffffu || row >= s_bounds.header.z) { return; }
  if (visible(s_bounds.rows[row]) > 0.5) {
    let place = atomicAdd(&s_args[target_draw].instance_count, 1u);
    s_visible[s_args[target_draw].first_instance + place] = row;
  } else if (s_bounds.header.w != 0xffffffffu) {
    atomicAdd(&s_args[s_bounds.header.w].instance_count, 1u);
  }
}
`
    : `${firstTestMain(mode === 'draw')}`
}
`;
}

/** Texels of the statistics texture: candidates, rejected by the first test, culled, tests ran. */
export const OCCLUSION_STATISTICS_WIDTH = 4;

// One invocation: copies the two rejected-row counters where a texture read-back can get them.
const STATISTICS_WGSL = /* wgsl */ `
struct Stats { ran: vec4<f32> };
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds { header: vec4<u32>, rows: array<Aabb> };
struct DrawArgs {
  index_count: u32,
  instance_count: atomic<u32>,
  first_index: u32,
  base_vertex: u32,
  first_instance: u32,
};
@group(0) @binding(0) var<uniform> u: Stats;
@group(0) @binding(1) var<storage, read> s_bounds: Bounds;
@group(0) @binding(2) var<storage, read_write> s_first: array<DrawArgs>;
@group(0) @binding(3) var<storage, read_write> s_retest: array<DrawArgs>;
@group(0) @binding(4) var t_stats: texture_storage_2d<r32float, write>;
@compute @workgroup_size(1)
fn cs_main() {
  let counter = s_bounds.header.w;
  var rejected = 0u;
  var culled = 0u;
  if (u.ran.x > 0.5 && counter != 0xffffffffu) {
    rejected = atomicLoad(&s_first[counter].instance_count);
    culled = atomicLoad(&s_retest[counter].instance_count);
  }
  textureStore(t_stats, vec2<i32>(0, 0), vec4<f32>(f32(s_bounds.header.y), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(1, 0), vec4<f32>(f32(rejected), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(2, 0), vec4<f32>(f32(culled), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(3, 0), vec4<f32>(u.ran.x, 0.0, 0.0, 1.0));
}
`;

/**
 * The verdict texture's alpha byte of a tested slot is `OCCLUSION_VERDICT_BASE` plus one of
 * these: which exit of the test decided the row.
 */
export const OCCLUSION_VERDICT_BASE = 200;
export const OCCLUSION_VERDICT_REASONS = [
  undefined,
  'hidden',
  'nearer-than-pyramid',
  'crosses-near-plane',
  'wider-than-coarsest-level',
  'no-bounds-row',
] as const;

function firstTestMain(draw: boolean): string {
  return /* wgsl */ `
@compute @workgroup_size(${GROUP})
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= u32(u.verdict.y)) { return; }
  let width = u32(u.verdict.x);
  let texel = vec2<i32>(i32(slot % width), i32(slot / width));
  if (slot >= s_bounds.header.y) {
    textureStore(t_verdict, texel, vec4<f32>(0.0));
    return;
  }
  let row = s_rows[s_bounds.header.x + slot];
  var seen = 1.0;
  why = 5.0;
  read_level = 0.0;
  if (row < s_bounds.header.z) { seen = visible(s_bounds.rows[row]); }
${
  draw
    ? `  let target_draw = s_slot_draw[slot];
  if (target_draw != 0xffffffffu) {
    if (seen > 0.5) {
      let place = atomicAdd(&s_args[target_draw].instance_count, 1u);
      s_visible[s_args[target_draw].first_instance + place] = row;
    } else if (s_bounds.header.w != 0xffffffffu) {
      atomicAdd(&s_args[s_bounds.header.w].instance_count, 1u);
    }
  }`
    : ''
}
  textureStore(
    t_verdict,
    texel,
    vec4<f32>(
      (seen * 128.0 + read_level) / 255.0,
      f32(row & 255u) / 255.0,
      f32((row >> 8u) & 255u) / 255.0,
      (200.0 + why) / 255.0,
    ),
  );
}
`;
}

export interface OcclusionCullKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** Slots the verdict texture holds, rounded up to whole rows. Default 65536. */
  readonly capacity?: number | undefined;
  /**
   * Draw the main opaque list from the rows found visible. Needs a device that supports
   * indirect draws with a first instance; refused otherwise.
   */
  readonly draw?: boolean | undefined;
}

export interface OcclusionCullInspection {
  /** One RGBA8 texel per candidate slot; see the module comment for the channels. */
  readonly verdictTexture: TextureId;
  readonly width: number;
  readonly height: number;
  /** Whether the main opaque list is drawn from the verdicts. */
  readonly draws: boolean;
  /** Bytes held: the verdict texture and the executor's bounds and occluded-draw buffers. */
  readonly bytes: number;
  /** Frames in which the test ran. */
  readonly tests: number;
  /** Frames in which the retest ran. */
  readonly retests: number;
}

export interface OcclusionCullKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /**
   * With `draw`: the retest at `after-opaque-visible`, to register after the pyramid and beside
   * `feature`. The pyramid must be built at that stage too.
   */
  readonly retestFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  /**
   * With `draw`: an R32F texture of `OCCLUSION_STATISTICS_WIDTH` texels, written in a frame
   * only after `requestStatistics()`. Texels: candidate slots, rows the first test rejected,
   * rows still culled after the retest, 1 when the tests ran in that frame.
   */
  readonly statisticsTexture: TextureId | undefined;
  /** Asks the next frame to write `statisticsTexture`. */
  requestStatistics(): void;
  inspect(): OcclusionCullInspection;
  /**
   * Whether this frame's test has compacted the visible rows: the frame input's
   * `occlusionIndirect`. False until the pass has run in the frame being recorded, so a frame
   * without a usable pyramid draws its opaque list directly.
   */
  compactedThisFrame(): boolean;
  /** Frees the verdict texture and the executor's world-bounds buffer. */
  dispose(): void;
}

/**
 * Creates the occlusion test over `pyramid`, which must be built only from frames that set
 * `occlusionCandidates`. The test runs in those frames; with `draw`, their input must also pass
 * `compactedThisFrame` as `occlusionIndirect`.
 */
export function createOcclusionCullKernelFeature(
  assets: KernelAssetApi,
  pyramid: DepthPyramidKernelFeatureHandle,
  options: OcclusionCullKernelFeatureOptions = {},
): Result<OcclusionCullKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.occlusion-cull';
  const culling = assets.sceneCulling;
  if (culling === undefined) {
    return kernelErr(
      'kernel-capability-unsupported',
      name,
      'an executor that keeps scene bounds on the device',
      'this kernel has no sceneCulling',
    );
  }
  const draw = options.draw === true;
  if (draw && !culling.supportsIndirectDraws()) {
    return kernelErr(
      'kernel-capability-unsupported',
      name,
      'a device with indirect-first-instance',
      'this device cannot draw indirectly with a first instance',
    );
  }
  const height = Math.max(1, Math.ceil((options.capacity ?? 65536) / OCCLUSION_VERDICT_WIDTH));
  const capacity = height * OCCLUSION_VERDICT_WIDTH;
  const shader = assets.registerShaderProgram({
    code: cullWgsl(draw ? 'draw' : 'test'),
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.test`,
  });
  if (!shader.ok) return shader;
  const verdict = assets.createTexture({
    width: OCCLUSION_VERDICT_WIDTH,
    height,
    format: TEXTURE_FORMAT_RGBA8_UNORM,
    usage: VERDICT_USAGE,
    label: `${name}.verdict`,
  });
  if (!verdict.ok) {
    assets.destroyShaderProgram(shader.value);
    return verdict;
  }
  const retestShader = draw
    ? assets.registerShaderProgram({
        code: cullWgsl('retest'),
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: `${name}.retest`,
      })
    : undefined;
  if (retestShader !== undefined && !retestShader.ok) {
    assets.destroyTexture(verdict.value);
    assets.destroyShaderProgram(shader.value);
    return retestShader;
  }
  const statisticsShader = draw
    ? assets.registerShaderProgram({
        code: STATISTICS_WGSL,
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: `${name}.statistics`,
      })
    : undefined;
  const statisticsTexture =
    statisticsShader?.ok === true
      ? assets.createTexture({
          width: OCCLUSION_STATISTICS_WIDTH,
          height: 1,
          format: TEXTURE_FORMAT_R32_FLOAT,
          usage: VERDICT_USAGE,
          label: `${name}.statistics`,
        })
      : undefined;
  const statistics =
    statisticsShader?.ok === true && statisticsTexture?.ok === true
      ? { shader: statisticsShader.value, texture: statisticsTexture.value }
      : undefined;
  let statisticsRequested = false;
  culling.setBoundsEnabled(true);
  if (draw) culling.setIndirectDrawsEnabled(true);

  let tests = 0;
  let retests = 0;
  let compacted = false;
  const uniform = new Float32Array(20);
  const uniformBytes = new Uint8Array(uniform.buffer);
  uniform[16] = OCCLUSION_VERDICT_WIDTH;
  uniform[17] = capacity;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: options.stage ?? 'before-opaque',
    enabled: true,
    install(builder) {
      // Last frame's pyramid: a history read, so it is imported here under its own name.
      const history = builder.importTexture(
        `${name}.pyramid`,
        { format: 'r32float', mipLevelCount: DEPTH_PYRAMID_MAX_LEVELS },
        (frame) => pyramid.texture() ?? frame.defaultWhiteTexture,
      );
      if (!history.ok) return history;
      const out = builder.importTexture(
        `${name}.verdict`,
        { format: 'rgba8unorm' },
        // Resolved at the start of every frame, before any pass is asked whether it runs.
        () => {
          compacted = false;
          return verdict.value;
        },
      );
      if (!out.ok) return out;
      let bindings = 0;
      return builder.addComputePass(`${name}.test`, {
        textureReads: [history.value],
        textureWrites: [out.value],
        // Multisampled targets have no retest pass, so they draw directly.
        when: (frame) =>
          frame.occlusionCandidates && frame.sampleCount === 1 && pyramid.texture() !== undefined,
        prepare: (_frame, resources) => {
          uniform.set(pyramid.viewProjection(), 0);
          const slice = resources.writeUniform(uniformBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, history.value);
          resources.bindSceneBounds(set, 2);
          resources.bindSceneInstanceRows(set, 3);
          resources.bindTexture(set, 4, out.value);
          if (draw) resources.bindSceneOcclusionDraws(set, 5, 6, 7);
          bindings = set.finish();
          tests++;
          compacted = draw;
        },
        encode: (pass) => {
          pass.dispatch(shader.value, bindings as BindingSetId, 0, 0, capacity / GROUP);
        },
      });
    },
  };

  const statisticsUniform = new Float32Array(4);
  const statisticsUniformBytes = new Uint8Array(statisticsUniform.buffer);
  /** The statistics pass; recorded after the retest whatever the order of these calls. */
  const installStatistics = (
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
  ): Result<void, KernelError> => {
    if (statistics === undefined) return ok(undefined);
    const target = builder.importTexture(
      `${name}.statistics`,
      { format: 'r32float' },
      () => statistics.texture,
    );
    if (!target.ok) return target;
    let bindings = 0;
    return builder.addComputePass(`${name}.statistics`, {
      textureWrites: [target.value],
      when: () => statisticsRequested,
      prepare: (_frame, resources) => {
        statisticsRequested = false;
        statisticsUniform[0] = compacted ? 1 : 0;
        const slice = resources.writeUniform(statisticsUniformBytes);
        const set = resources.beginBindingSet();
        set.bindUniformSlice(0, slice.offset, slice.length);
        resources.bindSceneBounds(set, 1);
        resources.bindSceneOcclusionArguments(set, 2, 3);
        resources.bindTexture(set, 4, target.value);
        bindings = set.finish();
      },
      encode: (pass) => {
        pass.dispatch(statistics.shader, bindings as BindingSetId, 0, 0, 1);
      },
    });
  };

  const retestUniform = new Float32Array(20);
  const retestUniformBytes = new Uint8Array(retestUniform.buffer);
  retestUniform[16] = OCCLUSION_VERDICT_WIDTH;
  retestUniform[17] = capacity;
  const retestFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined =
    retestShader === undefined
      ? undefined
      : {
          name: `${name}.retest`,
          stage: 'after-opaque-visible',
          dependencies: [pyramid.feature.name],
          enabled: true,
          install(builder) {
            // The pyramid as rebuilt just before, in this stage, from the first pass's depth.
            const current = builder.importTexture(
              `${name}.retest.pyramid`,
              { format: 'r32float', mipLevelCount: DEPTH_PYRAMID_MAX_LEVELS },
              (frame) => pyramid.texture() ?? frame.defaultWhiteTexture,
            );
            if (!current.ok) return current;
            const first = builder.importTexture(
              `${name}.retest.verdict`,
              { format: 'rgba8unorm' },
              () => verdict.value,
            );
            if (!first.ok) return first;
            let bindings = 0;
            const retested = builder.addComputePass(`${name}.retest`, {
              textureReads: [current.value, first.value],
              when: () => compacted && pyramid.texture() !== undefined,
              prepare: (_frame, resources) => {
                retestUniform.set(pyramid.viewProjection(), 0);
                const slice = resources.writeUniform(retestUniformBytes);
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, slice.offset, slice.length);
                resources.bindTexture(set, 1, current.value);
                resources.bindSceneBounds(set, 2);
                resources.bindSceneInstanceRows(set, 3);
                resources.bindTexture(set, 4, first.value);
                resources.bindSceneOcclusionRetest(set, 5, 6, 7);
                bindings = set.finish();
                retests++;
              },
              encode: (pass) => {
                pass.dispatch(retestShader.value, bindings as BindingSetId, 0, 0, capacity / GROUP);
              },
            });
            return retested.ok ? installStatistics(builder) : retested;
          },
        };

  return ok({
    feature,
    retestFeature,
    statisticsTexture: statistics?.texture,
    requestStatistics() {
      statisticsRequested = statistics !== undefined;
    },
    inspect() {
      return {
        verdictTexture: verdict.value,
        width: OCCLUSION_VERDICT_WIDTH,
        height,
        draws: draw,
        bytes: capacity * 4 + culling.boundsBytes() + culling.indirectDrawsBytes(),
        tests,
        retests,
      };
    },
    compactedThisFrame: () => compacted,
    dispose() {
      if (draw) culling.setIndirectDrawsEnabled(false);
      culling.setBoundsEnabled(false);
      assets.destroyTexture(verdict.value);
      assets.destroyShaderProgram(shader.value);
      if (retestShader !== undefined) assets.destroyShaderProgram(retestShader.value);
      if (statisticsShader?.ok === true) assets.destroyShaderProgram(statisticsShader.value);
      if (statisticsTexture?.ok === true) assets.destroyTexture(statisticsTexture.value);
    },
  });
}
