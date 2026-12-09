// Stereo Output Composite KernelRenderFeature on KernelRenderGraph:
//   - Combines a host-captured off-axis left-eye 2D texture with the main display right-eye
//     output in `side-by-side` (0), `top-bottom` (1), or red-cyan `anaglyph` (2) layout,
//     respecting `swapEyes`.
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
  const eyeBlitRes = assets.registerShaderProgram({
    code: STEREO_EYE_BLIT_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.eye-blit`,
  });
  if (!eyeBlitRes.ok) return eyeBlitRes;
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const passShader: ShaderProgramId = shaderRes.value;
  const eyeBlitShader: ShaderProgramId = eyeBlitRes.value;
  const linearSampler: SamplerId = samplerRes.value;
  const uboF32 = new Float32Array(4);
  const uboBytes = new Uint8Array(uboF32.buffer);

  let params: StereoCompositeRuntimeParams = {
    active: false,
    leftEyeTextureId: undefined,
    layout: 0,
    swapEyes: false,
  };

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

      let bgId = 0;
      let bgLeft = 0;
      let bgRight = 0;
      const passRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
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
          const active = params.active && params.leftEyeTextureId !== undefined;
          if (active && (params.layout === 0 || params.layout === 1)) {
            const firstBg = (params.swapEyes ? bgRight : bgLeft) as BindingSetId;
            const secondBg = (params.swapEyes ? bgLeft : bgRight) as BindingSetId;
            if (params.layout === 0) {
              const halfW = frame.width * 0.5;
              pass.setViewport(0, 0, halfW, frame.height);
              pass.drawFullscreen(eyeBlitShader, firstBg);
              pass.setViewport(halfW, 0, halfW, frame.height);
              pass.drawFullscreen(eyeBlitShader, secondBg);
            } else {
              const halfH = frame.height * 0.5;
              pass.setViewport(0, 0, frame.width, halfH);
              pass.drawFullscreen(eyeBlitShader, firstBg);
              pass.setViewport(0, halfH, frame.width, halfH);
              pass.drawFullscreen(eyeBlitShader, secondBg);
            }
            return;
          }
          pass.drawFullscreen(passShader, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false, leftEyeTextureId: undefined, layout: 0, swapEyes: false };
    },
  });
}
