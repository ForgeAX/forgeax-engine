// Shared per-view conservative HZB Depth Pyramid (`r32float` mip chain) on KernelRenderGraph.
// Consumes the single-authority WGSL from `@forgeax/engine-shader` (`depth-pyramid-{sample,seed,reduce}.wgsl`),
// aliases transient pyramid storage via `KernelRenderGraph`'s `TransientTexturePool`, and supports
// both compute and portable fragment (WebGL2) execution lanes with zero per-frame JS allocations.

import {
  DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
import type { KernelStandardPipelineFrame } from './types.js';

export interface KernelDepthPyramidExtent {
  readonly width: number;
  readonly height: number;
}

export interface KernelDepthPyramidLevelPlan extends KernelDepthPyramidExtent {
  readonly level: number;
}

export interface KernelDepthPyramidPlan {
  readonly extent: KernelDepthPyramidExtent;
  readonly mipLevelCount: number;
  readonly levels: readonly KernelDepthPyramidLevelPlan[];
  readonly paddedView: boolean;
}

function nextPowerOfTwo(value: number): number {
  let v = Math.max(1, value | 0);
  v -= 1;
  v |= v >> 1;
  v |= v >> 2;
  v |= v >> 4;
  v |= v >> 8;
  v |= v >> 16;
  return v + 1;
}

export function extractProjectionNearFar(camera: {
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly proj?: ArrayLike<number> | undefined;
}): { readonly near: number; readonly far: number; readonly isOrtho: number } {
  const proj = camera.proj;
  const isOrtho = proj !== undefined && Math.abs(proj[15] ?? 0) > 0.5 ? 1 : 0;
  let near = camera.near;
  let far = camera.far;
  if ((near === undefined || far === undefined) && proj !== undefined && proj.length >= 16) {
    const p22 = proj[10] ?? 0;
    const p32 = proj[14] ?? 0;
    if (isOrtho === 0 && p22 > 1e-8 && p32 > 1e-8) {
      // Reverse-Z perspective: p22 = near / (far - near), p32 = far * near / (far - near)
      if (near === undefined) near = p32 / (1 + p22);
      if (far === undefined) far = p32 / p22;
    } else if (isOrtho === 1 && Math.abs(p22) > 1e-8) {
      // Reverse-Z ortho: d = (far - z) / (far - near) = p22 * (-z) + p32 -> p22 = 1/(far-near), p32 = far/(far-near)
      const invRange = Math.abs(p22);
      const range = 1 / invRange;
      if (far === undefined) far = p32 * range;
      if (near === undefined) near = (far ?? range) - range;
    }
  }
  const safeNear = Math.max(1e-4, near ?? 0.1);
  const safeFar = Math.max(safeNear + 1e-2, far ?? 1000);
  return { near: safeNear, far: safeFar, isOrtho };
}

/**
 * Derives the HZB pyramid extent and mip chain for a view of `width x height`.
 * Matches `packages/render/src/depth-pyramid/plan.ts` and `planPaddedViewDepthPyramid`.
 */
export function buildKernelDepthPyramidPlan(
  width: number,
  height: number,
  options: { readonly paddedView?: boolean; readonly mipLevelLimit?: number } = {},
): KernelDepthPyramidPlan {
  const paddedView = options.paddedView ?? true;
  const clampedW = Math.max(1, width | 0);
  const clampedH = Math.max(1, height | 0);
  const halfW = Math.max(1, paddedView ? Math.ceil(clampedW / 2) : Math.floor(clampedW / 2));
  const halfH = Math.max(1, paddedView ? Math.ceil(clampedH / 2) : Math.floor(clampedH / 2));
  const level0W = paddedView ? nextPowerOfTwo(halfW) : halfW;
  const level0H = paddedView ? nextPowerOfTwo(halfH) : halfH;

  const levels: KernelDepthPyramidLevelPlan[] = [];
  let cw = level0W;
  let ch = level0H;
  let level = 0;
  const limit = options.mipLevelLimit !== undefined ? Math.max(1, options.mipLevelLimit | 0) : 32;
  while (levels.length < limit) {
    levels.push({ level, width: cw, height: ch });
    if (cw === 1 && ch === 1) break;
    cw = Math.max(1, Math.floor(cw / 2));
    ch = Math.max(1, Math.floor(ch / 2));
    level += 1;
  }
  return {
    extent: { width: level0W, height: level0H },
    mipLevelCount: levels.length,
    levels,
    paddedView,
  };
}

export interface KernelDepthPyramidShaders {
  readonly seedFurthestCompute: ShaderProgramId;
  readonly seedFurthestMsaaCompute: ShaderProgramId;
  readonly reduceFurthestCompute: ShaderProgramId;
  readonly seedFurthestFragment: ShaderProgramId;
  readonly seedFurthestPaddedFragment: ShaderProgramId;
  readonly reduceFurthestFragment: ShaderProgramId;
}

/** Registers the shared per-view HZB depth pyramid shader programs from `@forgeax/engine-shader`. */
export function createKernelDepthPyramidShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
): Result<KernelDepthPyramidShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  let seedFurthestCompute = zero;
  let seedFurthestMsaaCompute = zero;
  let reduceFurthestCompute = zero;

  if (supportsCompute) {
    const s1 = assets.registerShaderProgram({
      code: DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
      computeEntryPoint: 'depth_pyramid_seed_furthest',
      layoutFamilyId: 0,
      label: 'standard.hzb-seed-furthest',
    });
    if (!s1.ok) return s1;
    seedFurthestCompute = s1.value;

    const s2 = assets.registerShaderProgram({
      code: DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
      computeEntryPoint: 'depth_pyramid_seed_furthest_resolve_msaa',
      layoutFamilyId: 0,
      label: 'standard.hzb-seed-furthest-msaa',
    });
    if (!s2.ok) return s2;
    seedFurthestMsaaCompute = s2.value;

    const r1 = assets.registerShaderProgram({
      code: DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
      computeEntryPoint: 'depth_pyramid_reduce_furthest',
      layoutFamilyId: 0,
      label: 'standard.hzb-reduce-furthest',
    });
    if (!r1.ok) return r1;
    reduceFurthestCompute = r1.value;
  }

  const sf1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_furthest_fragment',
    layoutFamilyId: 0,
    colorFormats: ['r32float'],
    label: 'standard.hzb-seed-furthest-fragment',
  });
  if (!sf1.ok) return sf1;

  const sf2 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_furthest_padded_fragment',
    layoutFamilyId: 0,
    colorFormats: ['r32float'],
    label: 'standard.hzb-seed-furthest-padded-fragment',
  });
  if (!sf2.ok) return sf2;

  const rf1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_reduce_furthest_fragment',
    layoutFamilyId: 0,
    colorFormats: ['r32float'],
    label: 'standard.hzb-reduce-furthest-fragment',
  });
  if (!rf1.ok) return rf1;

  return ok({
    seedFurthestCompute,
    seedFurthestMsaaCompute,
    reduceFurthestCompute,
    seedFurthestFragment: sf1.value,
    seedFurthestPaddedFragment: sf2.value,
    reduceFurthestFragment: rf1.value,
  });
}

export interface KernelDepthPyramidGraphOutput {
  readonly texture: KernelGraphTextureHandle;
  readonly pyramidView: KernelGraphTextureViewHandle;
  readonly levelViews: readonly KernelGraphTextureViewHandle[];
  readonly plan: KernelDepthPyramidPlan;
}

export interface AddKernelDepthPyramidOptions {
  readonly label?: string | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly paddedView?: boolean | undefined;
  readonly mipLevelLimit?: number | undefined;
  readonly multisampled?: boolean | undefined;
  readonly supportsCompute: boolean;
  readonly shaders: KernelDepthPyramidShaders;
}

/**
 * Installs a single per-view `r32float` conservative furthest-depth HZB pyramid
 * (`hzb-seed` + `hzb-reduce-1..N`) into `KernelRenderGraph`, backed by `TransientTexturePool`.
 */
export function addKernelDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDepthPyramidOptions,
): Result<KernelDepthPyramidGraphOutput, KernelError> {
  const prefix = options.label ?? 'hzb';
  const explicitWidth = options.width;
  const explicitHeight = options.height;
  const hasExplicitSize = explicitWidth !== undefined && explicitHeight !== undefined;
  const paddedView = hasExplicitSize ? (options.paddedView ?? true) : false;
  const plan = hasExplicitSize
    ? buildKernelDepthPyramidPlan(explicitWidth, explicitHeight, {
        paddedView,
        ...(options.mipLevelLimit === undefined ? {} : { mipLevelLimit: options.mipLevelLimit }),
      })
    : buildKernelDepthPyramidPlan(64, 64, {
        paddedView: false,
        mipLevelLimit: options.mipLevelLimit ?? 5,
      });

  const texRes = builder.createTexture(
    `${prefix}-furthest`,
    hasExplicitSize
      ? {
          format: 'r32float',
          width: plan.extent.width,
          height: plan.extent.height,
          mipLevelCount: plan.mipLevelCount,
        }
      : {
          format: 'r32float',
          scale: 0.5,
          mipLevelCount: plan.mipLevelCount,
        },
  );
  if (!texRes.ok) return texRes;
  const texture = texRes.value;

  const levelViews: KernelGraphTextureViewHandle[] = [];
  for (let m = 0; m < plan.mipLevelCount; m++) {
    levelViews.push(builder.view(texture, { baseMipLevel: m, mipLevelCount: 1 }));
  }
  const pyramidView = builder.view(texture, {
    baseMipLevel: 0,
    mipLevelCount: plan.mipLevelCount,
  });
  const depthView = builder.view(options.depth, { aspect: 'depth-only' });
  const viewUboF32 = new Float32Array(4); // temporalProjection: [near, far, isOrtho, 0]
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);

  const useCompute = options.supportsCompute && options.shaders.seedFurthestCompute !== 0;
  const mip0 = levelViews[0] as KernelGraphTextureViewHandle;
  const mip0Plan = plan.levels[0] as KernelDepthPyramidLevelPlan;

  const writeProjectionUbo = (frame: KernelStandardPipelineFrame): void => {
    const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);
    viewUboF32[0] = near;
    viewUboF32[1] = far;
    viewUboF32[2] = isOrtho;
    viewUboF32[3] = 0;
  };

  if (useCompute) {
    let seedBg: BindingSetId = 0 as BindingSetId;
    const seedRes = builder.addComputePass(`${prefix}-seed`, {
      when: (frame) => !frame.compositeOnly,
      textureReads: [depthView],
      textureWrites: [mip0],
      prepare(frame, res) {
        writeProjectionUbo(frame);
        const u = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, depthView);
        res.bindTexture(b, 1, mip0);
        b.bindUniformSlice(2, u.offset, u.length);
        seedBg = b.finish();
      },
      encode(pass, frame) {
        if (seedBg === 0) return;
        const shader =
          options.multisampled === true || frame.sampleCount === 4
            ? options.shaders.seedFurthestMsaaCompute
            : options.shaders.seedFurthestCompute;
        const dw = hasExplicitSize ? mip0Plan.width : Math.max(1, Math.round(frame.width * 0.5));
        const dh = hasExplicitSize ? mip0Plan.height : Math.max(1, Math.round(frame.height * 0.5));
        pass.dispatch(shader, seedBg, 0, 0, Math.ceil(dw / 8), Math.ceil(dh / 8), 1);
      },
    });
    if (!seedRes.ok) return seedRes;

    for (let m = 1; m < plan.mipLevelCount; m++) {
      const srcView = levelViews[m - 1] as KernelGraphTextureViewHandle;
      const dstView = levelViews[m] as KernelGraphTextureViewHandle;
      const dstPlan = plan.levels[m] as KernelDepthPyramidLevelPlan;
      const mipLevel = m;
      let reduceBg: BindingSetId = 0 as BindingSetId;
      const reduceRes = builder.addComputePass(`${prefix}-reduce-${m}`, {
        when: (frame) => !frame.compositeOnly,
        textureReads: [srcView],
        textureWrites: [dstView],
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcView);
          res.bindTexture(b, 1, dstView);
          reduceBg = b.finish();
        },
        encode(pass, frame) {
          if (reduceBg === 0) return;
          const dw = hasExplicitSize
            ? dstPlan.width
            : Math.max(1, Math.round(frame.width * 0.5) >> mipLevel);
          const dh = hasExplicitSize
            ? dstPlan.height
            : Math.max(1, Math.round(frame.height * 0.5) >> mipLevel);
          pass.dispatch(
            options.shaders.reduceFurthestCompute,
            reduceBg,
            0,
            0,
            Math.ceil(dw / 8),
            Math.ceil(dh / 8),
            1,
          );
        },
      });
      if (!reduceRes.ok) return reduceRes;
    }
  } else {
    // Portable fragment Hi-Z fallback (WebGL2 / no storage textures)
    let seedBg: BindingSetId = 0 as BindingSetId;
    const seedRes = builder.addRasterPass(`${prefix}-seed`, {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView],
      colorAttachments: [
        { target: mip0, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(frame, res) {
        writeProjectionUbo(frame);
        const u = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, depthView);
        b.bindUniformSlice(1, u.offset, u.length);
        seedBg = b.finish();
      },
      encode(pass) {
        if (seedBg === 0) return;
        pass.drawFullscreen(
          paddedView
            ? options.shaders.seedFurthestPaddedFragment
            : options.shaders.seedFurthestFragment,
          seedBg,
        );
      },
    });
    if (!seedRes.ok) return seedRes;

    for (let m = 1; m < plan.mipLevelCount; m++) {
      const srcView = levelViews[m - 1] as KernelGraphTextureViewHandle;
      const dstView = levelViews[m] as KernelGraphTextureViewHandle;
      let reduceBg: BindingSetId = 0 as BindingSetId;
      const reduceRes = builder.addRasterPass(`${prefix}-reduce-${m}`, {
        when: (frame) => !frame.compositeOnly,
        reads: [srcView],
        colorAttachments: [
          { target: dstView, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcView);
          reduceBg = b.finish();
        },
        encode(pass) {
          if (reduceBg === 0) return;
          pass.drawFullscreen(options.shaders.reduceFurthestFragment, reduceBg);
        },
      });
      if (!reduceRes.ok) return reduceRes;
    }
  }

  return ok({ texture, pyramidView, levelViews, plan });
}
