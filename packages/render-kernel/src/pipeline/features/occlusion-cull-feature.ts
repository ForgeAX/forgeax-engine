import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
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
export const OCCLUSION_VISIBLE_WGSL = PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/001'];

function cullWgsl(mode: 'test' | 'draw' | 'retest'): string {
  const draw = mode !== 'test';
  return PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/005']
    .replaceAll(
      '__FX_TPL_0__',
      String(
        mode === 'retest'
          ? '@group(0) @binding(4) var t_first: texture_2d<f32>;'
          : '@group(0) @binding(4) var t_verdict: texture_storage_2d<rgba8unorm, write>;',
      ),
    )
    .replaceAll(
      '__FX_TPL_1__',
      String(draw ? PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/002'] : ''),
    )
    .replaceAll('__FX_TPL_2__', String(OCCLUSION_VISIBLE_WGSL))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        mode === 'retest'
          ? PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/003'].replaceAll(
              '__FX_TPL_0__',
              String(GROUP),
            )
          : `${firstTestMain(mode === 'draw')}`,
      ),
    );
}

/** Texels of the statistics texture: candidates, rejected by the first test, culled, tests ran. */
export const OCCLUSION_STATISTICS_WIDTH = 4;

// One invocation: copies the two rejected-row counters where a texture read-back can get them.
const STATISTICS_WGSL = PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/004'];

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
  return PIPELINE_WGSL_ASSETS['features__occlusion_cull_feature/006']
    .replaceAll('__FX_TPL_0__', String(GROUP))
    .replaceAll(
      '__FX_TPL_1__',
      String(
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
          : '',
      ),
    );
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
