// Depth pyramid feature on KernelRenderGraph:
// - `'shared-hzb'` mode (and `createSharedHzbKernelFeature`) delegates directly to the single
//   authoritative per-view HZB builder in `../depth-pyramid.ts` (`r32float` padded pow2 linear view
//   distance, reusing `targets.extras.hzb` if already published, compute + WebGL2 odd-mip scratch).
// - `'occlusion-ndc'` mode (default for `occlusion-cull-feature.ts` backward compatibility) retains
//   the persistent previous-frame Reverse-Z NDC farthest-depth pyramid (`texture()`, `viewProjection()`,
//   `inspect()`) with lazy non-fatal MSAA shader registration and odd-mip scratch+copy alternation.

import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_R32_FLOAT } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureRef,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../../handles.js';
import {
  addKernelDepthPyramidPasses,
  createKernelDepthPyramidShaders,
  DEPTH_PYRAMID_FORMAT,
  destroyKernelDepthPyramidShaders,
  isOddMipScratchLevel,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidReduction,
  type KernelDepthPyramidShaders,
  SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY,
  SHARED_VIEW_HZB_EXTRA_KEY,
} from '../depth-pyramid.js';
import {
  GPU_TEX_RENDER_ATTACHMENT,
  GPU_TEX_TEXTURE_BINDING,
} from '../standard-renderer-helpers.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;

/** Levels a pyramid can have: enough to reduce a 16384-texel side to one texel. */
export const DEPTH_PYRAMID_MAX_LEVELS = 14;

const NDC_VERTEX = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
fn covered(target_px: vec2<i32>, target_size: vec2<i32>, source_size: vec2<i32>) -> vec4<i32> {
  let lo = (target_px * source_size) / target_size;
  let hi = min(((target_px + vec2<i32>(1)) * source_size + target_size - vec2<i32>(1)) / target_size,
    source_size) - vec2<i32>(1);
  return vec4<i32>(lo, max(lo, hi));
}
struct Target { size: vec4<f32> };
@group(0) @binding(0) var<uniform> u_target: Target;
`;

function firstLevelNdcWgsl(msaa: boolean): string {
  return /* wgsl */ `${NDC_VERTEX}
@group(0) @binding(1) var t_depth: ${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let source_size = vec2<i32>(textureDimensions(t_depth${msaa ? '' : ', 0'}));
  let range = covered(vec2<i32>(pos.xy), vec2<i32>(u_target.size.xy), source_size);
  var farthest = 1.0;
  for (var y = range.y; y <= min(range.w, range.y + 3); y++) {
    for (var x = range.x; x <= min(range.z, range.x + 3); x++) {
${
  msaa
    ? '      for (var s = 0; s < 4; s++) { farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), s)); }'
    : '      farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), 0));'
}
    }
  }
  return vec4<f32>(farthest, 0.0, 0.0, 1.0);
}
`;
}

const NEXT_LEVEL_NDC_WGSL = /* wgsl */ `${NDC_VERTEX}
@group(0) @binding(1) var t_level: texture_2d<f32>;
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let source_size = vec2<i32>(textureDimensions(t_level, 0));
  let range = covered(vec2<i32>(pos.xy), vec2<i32>(u_target.size.xy), source_size);
  var farthest = 1.0;
  for (var y = range.y; y <= min(range.w, range.y + 3); y++) {
    for (var x = range.x; x <= min(range.z, range.x + 3); x++) {
      farthest = min(farthest, textureLoad(t_level, vec2<i32>(x, y), 0).r);
    }
  }
  return vec4<f32>(farthest, 0.0, 0.0, 1.0);
}
`;

export type DepthPyramidFeatureMode = 'occlusion-ndc' | 'shared-hzb';

export interface DepthPyramidKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /**
   * `'shared-hzb'` delegates directly to `depth-pyramid.ts` (padded pow2 linear view-distance HZB).
   * `'occlusion-ndc'` (default) maintains the persistent previous-frame Reverse-Z NDC pyramid
   * required by `occlusion-cull-feature.ts`.
   */
  readonly mode?: DepthPyramidFeatureMode | undefined;
  /** Stop reducing once both sides of a level are at most this many texels (`'occlusion-ndc'`). Default 8. */
  readonly coarsestSide?: number | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** Whether backend supports compute shaders (`'shared-hzb'` mode). */
  readonly supportsCompute?: boolean | undefined;
  /** Whether backend supports storage textures (`'shared-hzb'` mode). */
  readonly supportsStorageTexture?: boolean | undefined;
  /** Optional pre-registered HZB shaders (`'shared-hzb'` mode). */
  readonly shaders?: KernelDepthPyramidShaders | undefined;
  /** Padded pow2 view extent (`'shared-hzb'` mode, default `true`). */
  readonly paddedView?: boolean | undefined;
  /** Optional mip level budget (`'shared-hzb'` mode). */
  readonly mipLevelLimit?: number | undefined;
  /** Reduction bound (`'shared-hzb'` mode, default `'furthest'`). */
  readonly reduction?: KernelDepthPyramidReduction | undefined;
  /**
   * Frames whose depth the pyramid is built from; other frames leave it untouched. A consumer
   * that tests one view against it must restrict it to that view. Default: every frame.
   */
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
}

export interface DepthPyramidLevel {
  readonly width: number;
  readonly height: number;
}

export interface DepthPyramidInspection {
  /** The pyramid as last built, one mip per level; undefined before the first build. */
  readonly texture: TextureId | undefined;
  /** Mip sizes of the pyramid as last built, finest first; empty before the first build. */
  readonly levels: readonly DepthPyramidLevel[];
  /** Bytes of the texture currently held. */
  readonly bytes: number;
  /** Frames in which the pyramid was built. */
  readonly builds: number;
  /** Times the texture was replaced because the view's size changed. */
  readonly resizes: number;
  /** The view-projection the last build's depth was drawn with. */
  readonly viewProj: Float32Array | undefined;
}

export interface DepthPyramidKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  inspect(): DepthPyramidInspection;
  /** The pyramid as last built, or undefined; for per-frame readers, without allocating. */
  texture(): TextureId | undefined;
  /** The view-projection the last build's depth was drawn with; meaningful while `texture()` is defined. */
  viewProjection(): Float32Array;
  /** Last shared HZB graph output when operating in `'shared-hzb'` mode. */
  sharedOutput?(): KernelDepthPyramidGraphOutput | undefined;
  /** Frees the texture; the next frame builds a new pyramid. */
  retire(): void;
  dispose(): void;
}

/** Level sizes for a scene depth of the given size, finest first. */
export function depthPyramidLevelSizes(
  width: number,
  height: number,
  coarsestSide = 8,
): readonly (readonly [number, number])[] {
  const sizes: [number, number][] = [];
  let w = Math.max(1, Math.ceil(width / 2));
  let h = Math.max(1, Math.ceil(height / 2));
  while (sizes.length < DEPTH_PYRAMID_MAX_LEVELS) {
    sizes.push([w, h]);
    if (w <= coarsestSide && h <= coarsestSide) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return sizes;
}

function createSharedHzbDelegatedFeature(
  assets: KernelAssetApi,
  options: DepthPyramidKernelFeatureOptions,
): Result<DepthPyramidKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.depth-pyramid';
  const reduction: KernelDepthPyramidReduction = options.reduction ?? 'furthest';
  const extraKey =
    reduction === 'closest' ? SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY : SHARED_VIEW_HZB_EXTRA_KEY;
  const allowMsaa = options.supportsMsaaDepth !== false;
  const supportsCompute = options.supportsCompute ?? false;
  const supportsStorageTexture = options.supportsStorageTexture ?? supportsCompute;
  // Decouple 1x compute HZB from `allowMsaa`; only gate MSAA compute seed on `allowMsaa`.
  const canUseNativeHzb = supportsCompute && supportsStorageTexture;
  const ownsShaders = options.shaders === undefined;
  let ownedShaders: KernelDepthPyramidShaders | undefined = options.shaders;
  let lastOutput: KernelDepthPyramidGraphOutput | undefined;
  const viewProj = new Float32Array(16);

  const ensureShaders = (): Result<KernelDepthPyramidShaders, KernelError> => {
    if (ownedShaders !== undefined) return ok(ownedShaders);
    const created = createKernelDepthPyramidShaders(
      assets,
      canUseNativeHzb,
      supportsStorageTexture,
      allowMsaa,
    );
    if (!created.ok) return created;
    ownedShaders = created.value;
    return created;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: options.stage ?? 'after-depth',
    enabled: true,
    install(builder, targets) {
      // Single authority: if another stage already built the shared HZB, reuse it without duplicate passes.
      if (targets.extras?.[extraKey] !== undefined) {
        return ok(undefined);
      }
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = resolved1x ?? targets.sceneDepth;
      if (sourceDepth === undefined) return ok(undefined);

      const shadersRes = ensureShaders();
      if (!shadersRes.ok) return shadersRes;

      const extent = targets.sceneExtent;
      const hzbRes = addKernelDepthPyramidPasses(builder, {
        label: extraKey,
        reduction,
        depth: sourceDepth,
        depthSampleCount: resolved1x !== undefined ? 1 : undefined,
        ...(extent === undefined ? {} : { width: extent.width, height: extent.height }),
        paddedView: options.paddedView ?? true,
        ...(options.mipLevelLimit === undefined ? {} : { mipLevelLimit: options.mipLevelLimit }),
        multisampled: resolved1x !== undefined || !allowMsaa ? false : undefined,
        supportsCompute: canUseNativeHzb,
        supportsStorageTexture,
        shaders: shadersRes.value,
        targets: targets as MutableKernelPipelineTargets,
      });
      if (!hzbRes.ok) return hzbRes;
      lastOutput = hzbRes.value;
      targets.setExtra?.(extraKey, hzbRes.value.texture);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    inspect() {
      const levels =
        lastOutput?.plan.levels.map((l) => ({ width: l.width, height: l.height })) ?? [];
      return {
        texture: undefined,
        levels,
        bytes: levels.reduce((sum, l) => sum + l.width * l.height * 4, 0),
        builds: lastOutput !== undefined ? 1 : 0,
        resizes: 0,
        viewProj: undefined,
      };
    },
    texture: () => undefined,
    viewProjection: () => viewProj,
    sharedOutput: () => lastOutput,
    retire() {
      lastOutput = undefined;
    },
    dispose() {
      lastOutput = undefined;
      if (ownsShaders && ownedShaders !== undefined) {
        destroyKernelDepthPyramidShaders(assets, ownedShaders);
        ownedShaders = undefined;
      }
    },
  });
}

/**
 * Convenience constructor for a feature that publishes the single shared per-view padded HZB
 * via `depth-pyramid.ts`, reusing `targets.extras.hzb` whenever already constructed.
 */
export function createSharedHzbKernelFeature(
  assets: KernelAssetApi,
  options: Omit<DepthPyramidKernelFeatureOptions, 'mode'> = {},
): Result<DepthPyramidKernelFeatureHandle, KernelError> {
  return createSharedHzbDelegatedFeature(assets, { ...options, mode: 'shared-hzb' });
}

interface NdcPyramidStorage {
  texture: TextureId | undefined;
  readonly oddScratches: Map<number, TextureId>;
  levels: DepthPyramidLevel[];
  sourceWidth: number;
  sourceHeight: number;
  builds: number;
  resizes: number;
  built: boolean;
}

function createNdcPyramidStorage(): NdcPyramidStorage {
  return {
    texture: undefined,
    oddScratches: new Map<number, TextureId>(),
    levels: [],
    sourceWidth: 0,
    sourceHeight: 0,
    builds: 0,
    resizes: 0,
    built: false,
  };
}

function freeNdcStorage(assets: KernelAssetApi, state: NdcPyramidStorage): void {
  for (const scratchId of state.oddScratches.values()) assets.destroyTexture(scratchId);
  state.oddScratches.clear();
  if (state.texture !== undefined) assets.destroyTexture(state.texture);
  state.texture = undefined;
  state.levels = [];
  state.built = false;
}

function ensureNdcStorage(
  assets: KernelAssetApi,
  name: string,
  coarsestSide: number,
  state: NdcPyramidStorage,
  frame: KernelStandardPipelineFrame,
): boolean {
  if (
    state.texture !== undefined &&
    frame.width === state.sourceWidth &&
    frame.height === state.sourceHeight
  ) {
    return true;
  }
  if (state.texture !== undefined) state.resizes++;
  freeNdcStorage(assets, state);
  state.sourceWidth = frame.width;
  state.sourceHeight = frame.height;
  const sizes = depthPyramidLevelSizes(frame.width, frame.height, coarsestSide);
  const [width, height] = sizes[0] as readonly [number, number];
  const made = assets.createTexture({
    width,
    height,
    format: TEXTURE_FORMAT_R32_FLOAT,
    usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_DST,
    mipLevelCount: sizes.length,
    label: name,
  });
  if (!made.ok) return false;
  state.texture = made.value;
  for (let i = 1; i < sizes.length; i += 2) {
    const [sw, sh] = sizes[i] as readonly [number, number];
    const scratchRes = assets.createTexture({
      width: sw,
      height: sh,
      format: TEXTURE_FORMAT_R32_FLOAT,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC,
      mipLevelCount: 1,
      label: `${name}.reduce${i}.scratch`,
    });
    if (!scratchRes.ok) {
      freeNdcStorage(assets, state);
      return false;
    }
    state.oddScratches.set(i, scratchRes.value);
  }
  state.levels = sizes.map(([w, h]) => ({ width: w, height: h }));
  return true;
}

interface NdcReduceChainContext {
  readonly name: string;
  readonly state: NdcPyramidStorage;
  readonly admitted: (frame: KernelStandardPipelineFrame) => boolean;
  readonly ensure: (frame: KernelStandardPipelineFrame) => boolean;
  readonly firstProgram: ShaderProgramId;
  readonly nextProgram: ShaderProgramId;
  readonly resolveFirstMsaaProgram: (frame: KernelStandardPipelineFrame) => ShaderProgramId;
  readonly viewProj: Float32Array;
  readonly targetData: Float32Array;
  readonly targetBytes: Uint8Array;
}

function installNdcReduceChain(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  ctx: NdcReduceChainContext,
): Result<void, KernelError> {
  const { name, state, admitted, ensure } = ctx;
  const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
  const sourceDepth = resolved1x ?? targets.sceneDepth;
  if (sourceDepth === undefined) return ok(undefined);

  const depth = builder.view(sourceDepth, { aspect: 'depth-only' });
  const imported = builder.importTexture(
    name,
    { format: DEPTH_PYRAMID_FORMAT, mipLevelCount: DEPTH_PYRAMID_MAX_LEVELS },
    (frame) =>
      (admitted(frame) ? (ensure(frame) ? state.texture : undefined) : state.texture) ??
      frame.defaultWhiteTexture,
  );
  if (!imported.ok) return imported;

  let prevSource: KernelGraphTextureRef = depth;
  for (let index = 0; index < DEPTH_PYRAMID_MAX_LEVELS; index++) {
    const source = prevSource;
    const isOdd = isOddMipScratchLevel(index);
    const passName = `${name}.reduce${index}`;
    const mipView = builder.view(imported.value, { baseMipLevel: index, mipLevelCount: 1 });
    let scratchHandle: KernelGraphTextureRef | undefined;
    if (isOdd) {
      const scratchImp = builder.importTexture(
        `${passName}.scratch`,
        { format: DEPTH_PYRAMID_FORMAT, mipLevelCount: 1 },
        (frame) =>
          (admitted(frame)
            ? ensure(frame)
              ? state.oddScratches.get(index)
              : undefined
            : state.oddScratches.get(index)) ?? frame.defaultWhiteTexture,
      );
      if (!scratchImp.ok) return scratchImp;
      scratchHandle = scratchImp.value;
    }
    let bindings = 0;
    const pass = builder.addRasterPass(passName, {
      reads: [source],
      colorAttachments: [
        scratchHandle !== undefined
          ? { target: scratchHandle, loadOp: 'clear', storeOp: 'store' }
          : { target: imported.value, mipLevel: index, loadOp: 'clear', storeOp: 'store' },
      ],
      when: (frame) => admitted(frame) && ensure(frame) && index < state.levels.length,
      prepare: (frame, resources) => {
        const level = state.levels[index] as DepthPyramidLevel;
        ctx.targetData[0] = level.width;
        ctx.targetData[1] = level.height;
        const slice = resources.writeUniform(ctx.targetBytes);
        const set = resources.beginBindingSet();
        set.bindUniformSlice(0, slice.offset, slice.length);
        resources.bindTexture(set, 1, source);
        bindings = set.finish();
        if (index === 0) {
          ctx.viewProj.set(frame.camera.viewProj);
          state.builds++;
          state.built = true;
        }
      },
      encode: (pass, frame) => {
        const shader =
          index > 0
            ? ctx.nextProgram
            : resolved1x === undefined && frame.sampleCount === 4
              ? ctx.resolveFirstMsaaProgram(frame)
              : ctx.firstProgram;
        pass.drawFullscreen(shader, bindings as BindingSetId);
      },
    });
    if (!pass.ok) return pass;
    if (scratchHandle !== undefined) {
      const copyPass = builder.addCopyTexturePass(`${passName}.publish`, {
        source: scratchHandle,
        destination: mipView,
        width: () => state.levels[index]?.width ?? 1,
        height: () => state.levels[index]?.height ?? 1,
        when: (frame) => admitted(frame) && ensure(frame) && index < state.levels.length,
      });
      if (!copyPass.ok) return copyPass;
      prevSource = scratchHandle;
    } else {
      prevSource = mipView;
    }
  }
  return ok(undefined);
}

export function createDepthPyramidKernelFeature(
  assets: KernelAssetApi,
  options: DepthPyramidKernelFeatureOptions = {},
): Result<DepthPyramidKernelFeatureHandle, KernelError> {
  if (options.mode === 'shared-hzb') {
    return createSharedHzbDelegatedFeature(assets, options);
  }

  const name = options.name ?? 'kernel.depth-pyramid';
  const coarsestSide = Math.max(1, Math.floor(options.coarsestSide ?? 8));
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const admitted = options.when ?? (() => true);
  const program = (code: string, label: string) =>
    assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [DEPTH_PYRAMID_FORMAT],
      label: `${name}.${label}`,
    });

  const first = program(firstLevelNdcWgsl(false), 'first');
  if (!first.ok) return first;
  const next = program(NEXT_LEVEL_NDC_WGSL, 'next');
  if (!next.ok) {
    assets.destroyShaderProgram(first.value);
    return next;
  }

  let firstMsaaProgram: ShaderProgramId | undefined;
  let firstMsaaAttempted = false;
  const resolveFirstMsaaProgram = (frame: KernelStandardPipelineFrame): ShaderProgramId => {
    if (!allowMsaaDepth || !frame.supportsScene4Bgl) return first.value;
    if (!firstMsaaAttempted) {
      firstMsaaAttempted = true;
      const msaaRes = program(firstLevelNdcWgsl(true), 'first.msaa');
      if (msaaRes.ok) firstMsaaProgram = msaaRes.value;
    }
    return firstMsaaProgram ?? first.value;
  };

  const state = createNdcPyramidStorage();
  const viewProj = new Float32Array(16);
  const targetData = new Float32Array(4);
  const targetBytes = new Uint8Array(targetData.buffer);
  const ensure = (frame: KernelStandardPipelineFrame): boolean =>
    ensureNdcStorage(assets, name, coarsestSide, state, frame);

  const chainCtx: NdcReduceChainContext = {
    name,
    state,
    admitted,
    ensure,
    firstProgram: first.value,
    nextProgram: next.value,
    resolveFirstMsaaProgram,
    viewProj,
    targetData,
    targetBytes,
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: options.stage ?? 'after-opaque',
    enabled: true,
    install(builder, targets) {
      return installNdcReduceChain(builder, targets, chainCtx);
    },
  };

  return ok({
    feature,
    inspect() {
      return {
        texture: state.built ? state.texture : undefined,
        levels: state.built ? state.levels : [],
        bytes: state.levels.reduce((sum, level) => sum + level.width * level.height * 4, 0),
        builds: state.builds,
        resizes: state.resizes,
        viewProj: state.built ? viewProj : undefined,
      };
    },
    texture: () => (state.built ? state.texture : undefined),
    viewProjection: () => viewProj,
    retire: () => freeNdcStorage(assets, state),
    dispose() {
      freeNdcStorage(assets, state);
      assets.destroyShaderProgram(first.value);
      assets.destroyShaderProgram(next.value);
      if (firstMsaaProgram !== undefined) assets.destroyShaderProgram(firstMsaaProgram);
    },
  });
}
