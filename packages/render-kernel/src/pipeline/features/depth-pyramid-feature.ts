// Depth pyramid on the kernel render graph: farthest-depth reductions of a view's opaque scene
// depth, for consumers that ask whether something lies wholly behind what was drawn (occlusion
// culling). One R32F texture: mip 0 is half the scene depth's size rounded up, and every further
// mip halves again rounding down, as a mip chain does.
//
// Each texel holds the farthest depth (smallest value under Reverse-Z: depth runs 1 near to 0 far)
// of every source texel it covers, so a region's farthest depth is never understated at any level.
//
// The pyramid is an accelerator: nothing reads it unless a consumer is installed, and it is not
// registered by default. Its textures belong to the feature, are replaced on a size change and
// freed on dispose.

import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_R32_FLOAT } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../../handles.js';
import {
  GPU_TEX_RENDER_ATTACHMENT,
  GPU_TEX_TEXTURE_BINDING,
} from '../standard-renderer-helpers.js';
import type { KernelStandardPipelineFrame } from '../types.js';

/** Levels a pyramid can have: enough to reduce a 16384-texel side to one texel. */
export const DEPTH_PYRAMID_MAX_LEVELS = 14;

const VERTEX = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
// The source texels a target texel covers: [lo, hi] on each axis, at most three wide for a
// halving of an odd size.
fn covered(target_px: vec2<i32>, target_size: vec2<i32>, source_size: vec2<i32>) -> vec4<i32> {
  let lo = (target_px * source_size) / target_size;
  let hi = min(((target_px + vec2<i32>(1)) * source_size + target_size - vec2<i32>(1)) / target_size,
    source_size) - vec2<i32>(1);
  return vec4<i32>(lo, max(lo, hi));
}
struct Target { size: vec4<f32> };
@group(0) @binding(0) var<uniform> u_target: Target;
`;

/** First level: from the scene depth, with one or four samples per texel. */
function firstLevelWgsl(msaa: boolean): string {
  return /* wgsl */ `${VERTEX}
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

const NEXT_LEVEL_WGSL = /* wgsl */ `${VERTEX}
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

export interface DepthPyramidKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** Stop reducing once both sides of a level are at most this many texels. Default 8. */
  readonly coarsestSide?: number | undefined;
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

export function createDepthPyramidKernelFeature(
  assets: KernelAssetApi,
  options: DepthPyramidKernelFeatureOptions = {},
): Result<DepthPyramidKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.depth-pyramid';
  const coarsestSide = Math.max(1, Math.floor(options.coarsestSide ?? 8));
  const admitted = options.when ?? (() => true);
  const program = (code: string, label: string) =>
    assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['r32float'],
      label: `${name}.${label}`,
    });
  const first = program(firstLevelWgsl(false), 'first');
  if (!first.ok) return first;
  const firstMsaa = program(firstLevelWgsl(true), 'first.msaa');
  if (!firstMsaa.ok) return firstMsaa;
  const next = program(NEXT_LEVEL_WGSL, 'next');
  if (!next.ok) return next;
  const programs: readonly ShaderProgramId[] = [first.value, firstMsaa.value, next.value];

  let texture: TextureId | undefined;
  let levels: DepthPyramidLevel[] = [];
  let sourceWidth = 0;
  let sourceHeight = 0;
  let builds = 0;
  let resizes = 0;
  let built = false;
  const viewProj = new Float32Array(16);
  const targetData = new Float32Array(4);
  const targetBytes = new Uint8Array(targetData.buffer);

  const free = (): void => {
    if (texture !== undefined) assets.destroyTexture(texture);
    texture = undefined;
    levels = [];
    built = false;
  };

  /** Makes the texture match the frame's size; false when it could not be created. */
  const ensure = (frame: KernelStandardPipelineFrame): boolean => {
    if (texture !== undefined && frame.width === sourceWidth && frame.height === sourceHeight)
      return true;
    if (texture !== undefined) resizes++;
    free();
    sourceWidth = frame.width;
    sourceHeight = frame.height;
    const sizes = depthPyramidLevelSizes(frame.width, frame.height, coarsestSide);
    const [width, height] = sizes[0] as readonly [number, number];
    const made = assets.createTexture({
      width,
      height,
      format: TEXTURE_FORMAT_R32_FLOAT,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
      mipLevelCount: sizes.length,
      label: name,
    });
    if (!made.ok) return false;
    texture = made.value;
    levels = sizes.map(([w, h]) => ({ width: w, height: h }));
    return true;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: options.stage ?? 'after-opaque',
    enabled: true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const depth = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const imported = builder.importTexture(
        name,
        { format: 'r32float', mipLevelCount: DEPTH_PYRAMID_MAX_LEVELS },
        // The graph resolves targets before it asks a pass whether it runs, so the texture is
        // sized here.
        (frame) =>
          (admitted(frame) ? (ensure(frame) ? texture : undefined) : texture) ??
          frame.defaultWhiteTexture,
      );
      if (!imported.ok) return imported;
      for (let index = 0; index < DEPTH_PYRAMID_MAX_LEVELS; index++) {
        const source =
          index === 0
            ? depth
            : builder.view(imported.value, { baseMipLevel: index - 1, mipLevelCount: 1 });
        let bindings = 0;
        const pass = builder.addRasterPass(`${name}.reduce${index}`, {
          reads: [source],
          colorAttachments: [
            { target: imported.value, mipLevel: index, loadOp: 'clear', storeOp: 'store' },
          ],
          when: (frame) => admitted(frame) && ensure(frame) && index < levels.length,
          prepare: (frame, resources) => {
            const level = levels[index] as DepthPyramidLevel;
            targetData[0] = level.width;
            targetData[1] = level.height;
            const slice = resources.writeUniform(targetBytes);
            const set = resources.beginBindingSet();
            set.bindUniformSlice(0, slice.offset, slice.length);
            resources.bindTexture(set, 1, source);
            bindings = set.finish();
            if (index === 0) {
              viewProj.set(frame.camera.viewProj);
              builds++;
              built = true;
            }
          },
          encode: (pass, frame) => {
            const shader =
              index > 0 ? programs[2] : frame.sampleCount === 4 ? programs[1] : programs[0];
            pass.drawFullscreen(shader as ShaderProgramId, bindings as BindingSetId);
          },
        });
        if (!pass.ok) return pass;
      }
      return ok(undefined);
    },
  };

  return ok({
    feature,
    inspect() {
      return {
        texture: built ? texture : undefined,
        levels: built ? levels : [],
        bytes: levels.reduce((sum, level) => sum + level.width * level.height * 4, 0),
        builds,
        resizes,
        viewProj: built ? viewProj : undefined,
      };
    },
    texture: () => (built ? texture : undefined),
    viewProjection: () => viewProj,
    retire: free,
    dispose() {
      free();
      for (const id of programs) assets.destroyShaderProgram(id);
    },
  });
}
