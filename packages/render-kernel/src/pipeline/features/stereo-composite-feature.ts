// Stereo Output Composite KernelRenderFeature on KernelRenderGraph:
//   - Combines a host-captured off-axis left-eye 2D texture with the main display right-eye
//     output in `side-by-side` (0), `top-bottom` (1), or red-cyan `anaglyph` (2) layout,
//     respecting `swapEyes`.
//   - Uses exact integer viewport + scissor splits (`Math.floor(w / 2)` / `w - leftW`) to
//     eliminate 1px seams on odd widths/heights, preserves the first eye via `loadOp: 'load'`
//     for the second eye on `after-tonemap`, and destroys all GPU resources on `dispose()`.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import { STEREO_COMPOSITE_WGSL, STEREO_EYE_BLIT_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export interface StereoCompositeKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface StereoCompositeRuntimeParams {
  readonly active: boolean;
  readonly leftEyeTextureId: TextureId | undefined;
  readonly rightEyeTextureId?: TextureId | undefined;
  /** 0 = side-by-side, 1 = top-bottom, 2 = anaglyph. */
  readonly layout: 0 | 1 | 2;
  readonly swapEyes: boolean;
}

export interface StereoCompositeKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: StereoCompositeRuntimeParams): void;
  dispose(): void;
}

export interface StereoEyeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes exact integer eye viewport/scissor rects covering the full output surface with
 * zero overlap and zero 1px center seam on odd widths or heights.
 */
export function computeStereoEyeRects(
  width: number,
  height: number,
  layout: 0 | 1,
): { readonly first: StereoEyeRect; readonly second: StereoEyeRect } {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (layout === 0) {
    const leftW = w === 1 ? 1 : Math.floor(w / 2);
    const rightW = w - leftW;
    return {
      first: { x: 0, y: 0, width: leftW, height: h },
      second: { x: leftW, y: 0, width: rightW, height: h },
    };
  }
  const topH = h === 1 ? 1 : Math.floor(h / 2);
  const bottomH = h - topH;
  return {
    first: { x: 0, y: 0, width: w, height: topH },
    second: { x: 0, y: topH, width: w, height: bottomH },
  };
}

/**
 * Creates a Stereo Output Composite `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createStereoCompositeKernelFeature(
  assets: KernelAssetApi,
  options: StereoCompositeKernelFeatureOptions = {},
): Result<StereoCompositeKernelFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const featureName = options.name ?? 'kernel.stereo-composite';

  const shaderRes = assets.registerShaderProgram({
    code: STEREO_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.pass`,
  });
  if (!shaderRes.ok) return shaderRes;
  const passShader: ShaderProgramId = shaderRes.value;

  const eyeBlitRes = assets.registerShaderProgram({
    code: STEREO_EYE_BLIT_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.eye-blit`,
  });
  if (!eyeBlitRes.ok) {
    assets.destroyShaderProgram(passShader);
    return eyeBlitRes;
  }
  const eyeBlitShader: ShaderProgramId = eyeBlitRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) {
    assets.destroyShaderProgram(passShader);
    assets.destroyShaderProgram(eyeBlitShader);
    return samplerRes;
  }
  const linearSampler: SamplerId = samplerRes.value;

  const uboF32 = new Float32Array(4);
  const uboBytes = new Uint8Array(uboF32.buffer);

  let params: StereoCompositeRuntimeParams = {
    active: false,
    leftEyeTextureId: undefined,
    layout: 0,
    swapEyes: false,
  };

  const isSplitEyeActive = (): boolean =>
    params.active &&
    params.leftEyeTextureId !== undefined &&
    (params.layout === 0 || params.layout === 1);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-tonemap',
    after: ['kernel.smaa', 'kernel.editor-assistance'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const dstColor = targets.outputTarget ?? srcColor;
      const outRes =
        dstColor.id === srcColor.id
          ? builder.createTexture(`${featureName}.output`, { format: outputFormat })
          : ok(dstColor);
      if (!outRes.ok) return outRes;
      const outTarget = outRes.value;

      let bgId = 0;
      let bgLeft = 0;
      let bgRight = 0;

      // Pass 1: First eye (side-by-side / top-bottom) or full-frame anaglyph / passthrough.
      const firstPassRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor],
        colorAttachments: [
          { target: outTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const active = params.active && params.leftEyeTextureId !== undefined;
          if (active && (params.layout === 0 || params.layout === 1)) {
            const bL = res.beginBindingSet();
            bL.bindTexture(0, params.leftEyeTextureId as TextureId);
            bL.bindSampler(1, linearSampler);
            bgLeft = bL.finish();

            const bR = res.beginBindingSet();
            if (params.rightEyeTextureId !== undefined) {
              bR.bindTexture(0, params.rightEyeTextureId);
            } else {
              res.bindTexture(bR, 0, srcColor);
            }
            bR.bindSampler(1, linearSampler);
            bgRight = bR.finish();
            return;
          }
          uboF32[0] = params.layout;
          uboF32[1] = params.swapEyes ? 1.0 : 0.0;
          uboF32[2] = active ? 1.0 : 0.0;
          uboF32[3] = 0;
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          if (active && params.rightEyeTextureId !== undefined) {
            b.bindTexture(1, params.rightEyeTextureId);
          } else {
            res.bindTexture(b, 1, srcColor);
          }
          if (active && params.leftEyeTextureId !== undefined) {
            b.bindTexture(2, params.leftEyeTextureId);
          } else {
            res.bindTexture(b, 2, srcColor);
          }
          b.bindSampler(3, linearSampler);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          const w = Math.max(1, Math.floor(frame.width));
          const h = Math.max(1, Math.floor(frame.height));
          if (isSplitEyeActive()) {
            const layout = params.layout as 0 | 1;
            const { first } = computeStereoEyeRects(w, h, layout);
            const firstBg = (params.swapEyes ? bgRight : bgLeft) as BindingSetId;
            pass.setViewport(first.x, first.y, first.width, first.height);
            pass.setScissor(first.x, first.y, first.width, first.height);
            pass.drawFullscreen(eyeBlitShader, firstBg);
            return;
          }
          pass.setViewport(0, 0, w, h);
          pass.setScissor(0, 0, w, h);
          pass.drawFullscreen(passShader, bgId as BindingSetId);
        },
      });
      if (!firstPassRes.ok) return firstPassRes;

      // Pass 2: Second eye composite preserving the first eye via `loadOp: 'load'`.
      const secondPassRes = builder.addRasterPass(`${featureName}.second-eye`, {
        when: () => isSplitEyeActive(),
        reads: [srcColor],
        colorAttachments: [{ target: outTarget, loadOp: 'load', storeOp: 'store' }],
        encode: (pass, frame) => {
          if (!isSplitEyeActive()) return;
          const layout = params.layout as 0 | 1;
          const { second } = computeStereoEyeRects(frame.width, frame.height, layout);
          if (second.width <= 0 || second.height <= 0) return;
          const secondBg = (params.swapEyes ? bgLeft : bgRight) as BindingSetId;
          pass.setViewport(second.x, second.y, second.width, second.height);
          pass.setScissor(second.x, second.y, second.width, second.height);
          pass.drawFullscreen(eyeBlitShader, secondBg);
        },
      });
      if (!secondPassRes.ok) return secondPassRes;

      targets.setCurrentColor?.(outTarget);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      params = { active: false, leftEyeTextureId: undefined, layout: 0, swapEyes: false };
      assets.destroyShaderProgram(passShader);
      assets.destroyShaderProgram(eyeBlitShader);
      assets.destroySampler(linearSampler);
    },
  });
}
