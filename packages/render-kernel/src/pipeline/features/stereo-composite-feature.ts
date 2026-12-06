// Stereo Output Composite KernelRenderFeature on KernelRenderGraph:
//   - Combines a host-captured off-axis left-eye 2D texture with the main display right-eye
//     output in `side-by-side` (0), `top-bottom` (1), or red-cyan `anaglyph` (2) layout,
//     respecting `swapEyes`.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const STEREO_COMPOSITE_WGSL = /* wgsl */ `
struct StereoUniforms {
  // x: layout (0=side-by-side, 1=top-bottom, 2=anaglyph), y: swapEyes (0|1), z: enabled, w: pad
  params: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_stereo: StereoUniforms;
@group(0) @binding(1) var t_right: texture_2d<f32>;
@group(0) @binding(2) var t_left: texture_2d<f32>;
@group(0) @binding(3) var s_lin: sampler;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (u_stereo.params.z < 0.5) {
    return textureSampleLevel(t_right, s_lin, in.uv, 0.0);
  }
  let stereoMode = u32(u_stereo.params.x + 0.5);
  let swapped = u_stereo.params.y >= 0.5;

  if (stereoMode == 2u) {
    let l = textureSampleLevel(t_left, s_lin, in.uv, 0.0);
    let r = textureSampleLevel(t_right, s_lin, in.uv, 0.0);
    let first = select(l, r, swapped);
    let second = select(r, l, swapped);
    return vec4<f32>(first.r, second.g, second.b, 1.0);
  }

  if (stereoMode == 1u) {
    let is_first = in.uv.y < 0.5;
    let sub_uv = vec2<f32>(in.uv.x, select((in.uv.y - 0.5) * 2.0, in.uv.y * 2.0, is_first));
    let use_left = select(!is_first, is_first, !swapped);
    return select(
      textureSampleLevel(t_right, s_lin, sub_uv, 0.0),
      textureSampleLevel(t_left, s_lin, sub_uv, 0.0),
      use_left,
    );
  }

  // Default: side-by-side (0).
  let is_first = in.uv.x < 0.5;
  let sub_uv = vec2<f32>(select((in.uv.x - 0.5) * 2.0, in.uv.x * 2.0, is_first), in.uv.y);
  let use_left = select(!is_first, is_first, !swapped);
  return select(
    textureSampleLevel(t_right, s_lin, sub_uv, 0.0),
    textureSampleLevel(t_left, s_lin, sub_uv, 0.0),
    use_left,
  );
}
`;

export interface StereoCompositeKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface StereoCompositeRuntimeParams {
  readonly active: boolean;
  readonly leftEyeTextureId: TextureId | undefined;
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
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const passShader: ShaderProgramId = shaderRes.value;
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
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture(`${featureName}.output`, { format: outputFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const active = params.active && params.leftEyeTextureId !== undefined;
          uboF32[0] = params.layout;
          uboF32[1] = params.swapEyes ? 1.0 : 0.0;
          uboF32[2] = active ? 1.0 : 0.0;
          uboF32[3] = 0;
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          if (active && params.leftEyeTextureId !== undefined) {
            b.bindTexture(2, params.leftEyeTextureId);
          } else {
            res.bindTexture(b, 2, srcColor);
          }
          b.bindSampler(3, linearSampler);
          bgId = b.finish();
        },
        encode: (pass) => {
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
