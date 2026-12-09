// Screen-Space Sun Light Shafts (4-Pass Unreal Engine Directional-Light Light Shaft Bloom
// + GPU Gems 3 ch. 13 Cascaded Geometric Radial Blur) on KernelRenderGraph:
//   - Single WGSL authority: consumes `LIGHT_SHAFTS_MASK_WGSL`, `LIGHT_SHAFTS_MASK_MSAA_WGSL`,
//     `LIGHT_SHAFTS_BLUR_WGSL` (`fs_fine` & `fs_coarse`), and `LIGHT_SHAFTS_COMPOSITE_WGSL`
//     from `@forgeax/engine-shader` (`packages/shader/src/light-shafts.wgsl`).
//   - Pass 1 (`standard-light-shafts-mask`, ceil-half `rgba16float`): thresholded unoccluded
//     scene luminance within `0.2` screen heights of the projected sun (2x2 depth footprint;
//     4-sample average under 4x MSAA).
//   - Pass 2 (`standard-light-shafts-fine`, ceil-half `rgba16float`): geometric radial blur
//     covering `1/samples` of the coarse log-distance range with temporal IGN jitter.
//   - Pass 3 (`standard-light-shafts-blur`, ceil-half `rgba16float`): coarse geometric radial
//     blur tiling `samples^2` taps over pixel-to-sun with quadratic falloff `(1 - d/radius)^2`.
//   - Pass 4 (`standard-light-shafts`, full-res HDR): bilinear upsample * tint * intensity * fade
//     added to linear HDR scene color (pixels past `falloffRadius` stay unchanged).
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import {
  LIGHT_SHAFTS_BLUR_WGSL,
  LIGHT_SHAFTS_COMPOSITE_WGSL,
  LIGHT_SHAFTS_MASK_MSAA_WGSL,
  LIGHT_SHAFTS_MASK_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const LIGHT_SHAFTS_MASK_PASS = 'standard-light-shafts-mask';
export const LIGHT_SHAFTS_FINE_PASS = 'standard-light-shafts-fine';
export const LIGHT_SHAFTS_BLUR_PASS = 'standard-light-shafts-blur';
export const LIGHT_SHAFTS_COMPOSITE_PASS = 'standard-light-shafts';
export const LIGHT_SHAFTS_PASS_NAMES = Object.freeze([
  LIGHT_SHAFTS_MASK_PASS,
  LIGHT_SHAFTS_FINE_PASS,
  LIGHT_SHAFTS_BLUR_PASS,
  LIGHT_SHAFTS_COMPOSITE_PASS,
] as const);

export const LIGHT_SHAFTS_PARAMS_BYTES = 64;

/** Cosine between view forward and the sun below which shafts are fully faded. */
const ANGLE_FADE_COSINE = 0.34;
/** NDC distance past the screen edge where an off-screen sun fades out. */
const OFFSCREEN_FADE_NDC = 1;

const at = (values: ArrayLike<number>, index: number): number => values[index] ?? 0;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Mask and both radial passes run at ceil-half of the internal render extent. */
export function lightShaftsMaskSize(internal: {
  readonly width: number;
  readonly height: number;
}): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(1, Math.ceil(internal.width / 2)),
    height: Math.max(1, Math.ceil(internal.height / 2)),
  };
}

/**
 * Project a directional light (outgoing `direction`, so the sun lies along
 * `-direction`) through a column-major view-projection as a point at infinity.
 * `cameraWorld` is the camera's world matrix; its -Z column is the view forward.
 * Writes `[u, v, fade]` at `out[offset]`: screen UV (origin top-left) and
 * view-angle fade times off-screen fade in `[0, 1]`. Behind the view,
 * orthographic views (`w = 0`), and a zero direction write `[0.5, 0.5, 0]`.
 */
export function projectLightShaftSun(
  viewProjection: ArrayLike<number>,
  cameraWorld: ArrayLike<number>,
  direction: ArrayLike<number>,
  out: { [index: number]: number },
  offset = 0,
): void {
  out[offset] = 0.5;
  out[offset + 1] = 0.5;
  out[offset + 2] = 0;
  const length = Math.hypot(at(direction, 0), at(direction, 1), at(direction, 2));
  if (!(length > 0)) return;
  const sx = -at(direction, 0) / length;
  const sy = -at(direction, 1) / length;
  const sz = -at(direction, 2) / length;
  const row = (r: number) =>
    at(viewProjection, r) * sx + at(viewProjection, 4 + r) * sy + at(viewProjection, 8 + r) * sz;
  const clipX = row(0);
  const clipY = row(1);
  const clipW = row(3);
  const fx = -at(cameraWorld, 8);
  const fy = -at(cameraWorld, 9);
  const fz = -at(cameraWorld, 10);
  const forward = Math.hypot(fx, fy, fz);
  const cosine = forward > 0 ? (fx * sx + fy * sy + fz * sz) / forward : 0;
  if (!(clipW > 1e-6) || !(cosine > 0)) return;
  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;
  const outside = Math.max(Math.abs(ndcX), Math.abs(ndcY)) - 1;
  out[offset] = ndcX * 0.5 + 0.5;
  out[offset + 1] = 0.5 - ndcY * 0.5;
  out[offset + 2] =
    smoothstep(0, ANGLE_FADE_COSINE, cosine) * (1 - smoothstep(0, OFFSCREEN_FADE_NDC, outside));
}

export interface LightShaftsParamsSnapshot {
  readonly intensity: number;
  readonly threshold: number;
  readonly maxBrightness: number;
  readonly falloffRadius: number;
  readonly occlusionDepthRange: number;
  readonly samples: number;
  readonly tint: readonly [number, number, number];
}

export interface LightShaftsFrameInput {
  readonly viewProjection: ArrayLike<number>;
  readonly cameraWorld: ArrayLike<number>;
  /** Outgoing light direction (`-towardSun`). */
  readonly lightDirection: ArrayLike<number>;
  /** Directional light intensity; 0 (no sun) fades the shafts out. */
  readonly lightIntensity: number;
  readonly near: number;
  readonly far: number;
  readonly width: number;
  readonly height: number;
  readonly temporalFrameIndex: number;
}

/** Pack the one 64-byte parameter block shared by mask, fine blur, coarse blur and composite. */
export function packLightShaftsParams(
  shafts: LightShaftsParamsSnapshot,
  frame: LightShaftsFrameInput,
  out: Float32Array,
): Float32Array {
  projectLightShaftSun(frame.viewProjection, frame.cameraWorld, frame.lightDirection, out, 0);
  if (!(frame.lightIntensity > 0)) out[2] = 0;
  const fade = out[2] ?? 0;
  out[3] = frame.width / Math.max(1, frame.height);
  out[4] = shafts.threshold;
  out[5] = shafts.maxBrightness;
  out[6] = shafts.samples;
  out[7] = frame.temporalFrameIndex % 64;
  for (let channel = 0; channel < 3; channel += 1) {
    out[8 + channel] = (shafts.tint[channel] ?? 0) * shafts.intensity * fade;
  }
  out[11] = shafts.falloffRadius;
  out[12] = frame.near;
  out[13] = frame.far;
  out[14] = shafts.occlusionDepthRange;
  out[15] = 0;
  return out;
}

export interface LightShaftsKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface LightShaftsRuntimeParams {
  readonly active: boolean;
  /** Normalized direction TOWARD the sun (`-DirectionalLight.direction`). */
  readonly towardSun?: readonly [number, number, number] | undefined;
  /** Directional light intensity (<= 0 fades shafts out; defaults to 1 when active). */
  readonly lightIntensity?: number | undefined;
  readonly intensity?: number | undefined;
  readonly threshold?: number | undefined;
  readonly maxBrightness?: number | undefined;
  readonly falloffRadius?: number | undefined;
  readonly occlusionDepthRange?: number | undefined;
  readonly samples?: number | undefined;
  readonly tint?: readonly [number, number, number] | undefined;
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly temporalFrameIndex?: number | undefined;
}

export interface LightShaftsKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: LightShaftsRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates the canonical 4-pass Screen-Space Sun Light Shafts `KernelRenderFeature`
 * over `KernelRenderGraph`. Defaults to feature name `'standard-light-shafts'`.
 */
export function createLightShaftsKernelFeature(
  assets: KernelAssetApi & KernelOwnedAssetApi,
  options: LightShaftsKernelFeatureOptions = {},
): Result<LightShaftsKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? LIGHT_SHAFTS_COMPOSITE_PASS;
  const maskPassName =
    featureName === LIGHT_SHAFTS_COMPOSITE_PASS ? LIGHT_SHAFTS_MASK_PASS : `${featureName}-mask`;
  const finePassName =
    featureName === LIGHT_SHAFTS_COMPOSITE_PASS ? LIGHT_SHAFTS_FINE_PASS : `${featureName}-fine`;
  const blurPassName =
    featureName === LIGHT_SHAFTS_COMPOSITE_PASS ? LIGHT_SHAFTS_BLUR_PASS : `${featureName}-blur`;

  const samplerRes = assets.createSampler({
    minFilter: 'linear',
    magFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.linear-sampler`,
  });
  if (!samplerRes.ok) return samplerRes;
  const linearSampler: SamplerId = samplerRes.value;

  const createdShaders: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of createdShaders) assets.destroyShaderProgram(id);
    assets.destroySampler(linearSampler);
  };

  const maskRes = assets.registerShaderProgram({
    code: LIGHT_SHAFTS_MASK_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: `${maskPassName}.1x`,
  });
  if (!maskRes.ok) {
    cleanup();
    return maskRes;
  }
  createdShaders.push(maskRes.value);

  const maskMsaaRes = assets.registerShaderProgram({
    code: LIGHT_SHAFTS_MASK_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: `${maskPassName}.msaa`,
  });
  if (!maskMsaaRes.ok) {
    cleanup();
    return maskMsaaRes;
  }
  createdShaders.push(maskMsaaRes.value);

  const fineRes = assets.registerShaderProgram({
    code: LIGHT_SHAFTS_BLUR_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_fine',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: finePassName,
  });
  if (!fineRes.ok) {
    cleanup();
    return fineRes;
  }
  createdShaders.push(fineRes.value);

  const coarseRes = assets.registerShaderProgram({
    code: LIGHT_SHAFTS_BLUR_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_coarse',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: blurPassName,
  });
  if (!coarseRes.ok) {
    cleanup();
    return coarseRes;
  }
  createdShaders.push(coarseRes.value);

  const compRes = assets.registerShaderProgram({
    code: LIGHT_SHAFTS_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: featureName,
  });
  if (!compRes.ok) {
    cleanup();
    return compRes;
  }
  createdShaders.push(compRes.value);

  const maskShader: ShaderProgramId = maskRes.value;
  const maskMsaaShader: ShaderProgramId = maskMsaaRes.value;
  const fineShader: ShaderProgramId = fineRes.value;
  const coarseShader: ShaderProgramId = coarseRes.value;
  const compShader: ShaderProgramId = compRes.value;

  const state = {
    active: options.enabled ?? true,
    towardSun: [-0.35, 0.3, -0.89] as [number, number, number],
    lightIntensity: 1.0,
    intensity: 2.0,
    threshold: 0.1,
    maxBrightness: 1.0,
    falloffRadius: 0.6,
    occlusionDepthRange: 1000.0,
    samples: 16,
    tint: [1, 1, 1] as [number, number, number],
    near: undefined as number | undefined,
    far: undefined as number | undefined,
    temporalFrameIndex: undefined as number | undefined,
  };

  // 16 floats = 64 bytes (`LightShaftsParams`).
  const uboF32 = new Float32Array(LIGHT_SHAFTS_PARAMS_BYTES / 4);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const camWorldScratch = new Float32Array(16);
  const outgoingDirScratch = new Float32Array(3);
  let frameCounter = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    // Samples `sceneColor` and writes `${featureName}.output`.
    samplesSceneColorOnly: true,
    after: [
      'kernel.oit',
      'kernel.vfx',
      'kernel.volumetric-fog',
      'kernel.water-advanced',
      'kernel.depth-of-field',
    ],
    before: ['kernel.debug-draw'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const srcColor = targets.currentColor ?? targets.sceneColor;

      const maskTexRes = builder.createTexture(`${maskPassName}.tex`, {
        format: 'rgba16float',
        scale: 0.5,
      });
      if (!maskTexRes.ok) return maskTexRes;
      const fineTexRes = builder.createTexture(`${finePassName}.tex`, {
        format: 'rgba16float',
        scale: 0.5,
      });
      if (!fineTexRes.ok) return fineTexRes;
      const blurTexRes = builder.createTexture(`${blurPassName}.tex`, {
        format: 'rgba16float',
        scale: 0.5,
      });
      if (!blurTexRes.ok) return blurTexRes;
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      const maskTex = maskTexRes.value;
      const fineTex = fineTexRes.value;
      const blurTex = blurTexRes.value;
      const outTex = outRes.value;

      let uboSliceOffset = 0;
      let uboSliceLength = LIGHT_SHAFTS_PARAMS_BYTES;
      let maskBg = 0;
      let fineBg = 0;
      let blurBg = 0;
      let compBg = 0;

      const passMask = builder.addRasterPass(maskPassName, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: maskTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          if (frame.camera.view !== undefined) {
            kernelMat4Invert(frame.camera.view, camWorldScratch);
          } else {
            camWorldScratch.fill(0);
            camWorldScratch[0] = camWorldScratch[5] = camWorldScratch[10] = camWorldScratch[15] = 1;
          }
          outgoingDirScratch[0] = -state.towardSun[0];
          outgoingDirScratch[1] = -state.towardSun[1];
          outgoingDirScratch[2] = -state.towardSun[2];
          const temporalIdx = state.temporalFrameIndex ?? frameCounter;
          frameCounter = (frameCounter + 1) & 0x3f;
          packLightShaftsParams(
            state,
            {
              viewProjection: frame.camera.viewProj,
              cameraWorld: camWorldScratch,
              lightDirection: outgoingDirScratch,
              lightIntensity: state.active ? state.lightIntensity : 0,
              near: state.near ?? frame.camera.near ?? 0.1,
              far: state.far ?? frame.camera.far ?? 1000,
              width: frame.width,
              height: frame.height,
              temporalFrameIndex: temporalIdx,
            },
            uboF32,
          );
          const slice = res.writeUniform(uboBytes);
          uboSliceOffset = slice.offset;
          uboSliceLength = slice.length;

          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          b.bindSampler(1, linearSampler);
          b.bindUniformSlice(2, uboSliceOffset, uboSliceLength);
          res.bindTexture(b, 3, depthView);
          maskBg = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            frame.sampleCount === 4 ? maskMsaaShader : maskShader,
            maskBg as BindingSetId,
          );
        },
      });
      if (!passMask.ok) return passMask;

      const passFine = builder.addRasterPass(finePassName, {
        reads: [maskTex],
        colorAttachments: [
          { target: fineTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, maskTex);
          b.bindSampler(1, linearSampler);
          b.bindUniformSlice(2, uboSliceOffset, uboSliceLength);
          fineBg = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(fineShader, fineBg as BindingSetId);
        },
      });
      if (!passFine.ok) return passFine;

      const passBlur = builder.addRasterPass(blurPassName, {
        reads: [fineTex],
        colorAttachments: [
          { target: blurTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, fineTex);
          b.bindSampler(1, linearSampler);
          b.bindUniformSlice(2, uboSliceOffset, uboSliceLength);
          blurBg = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(coarseShader, blurBg as BindingSetId);
        },
      });
      if (!passBlur.ok) return passBlur;

      const passComp = builder.addRasterPass(featureName, {
        reads: [srcColor, blurTex],
        colorAttachments: [
          { target: outTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          b.bindSampler(1, linearSampler);
          b.bindUniformSlice(2, uboSliceOffset, uboSliceLength);
          res.bindTexture(b, 3, blurTex);
          compBg = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(compShader, compBg as BindingSetId);
        },
      });
      if (!passComp.ok) return passComp;

      targets.setCurrentColor?.(outTex);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(params) {
      state.active = params.active;
      if (params.towardSun !== undefined) {
        const len = Math.hypot(params.towardSun[0], params.towardSun[1], params.towardSun[2]) || 1;
        state.towardSun = [
          params.towardSun[0] / len,
          params.towardSun[1] / len,
          params.towardSun[2] / len,
        ];
      }
      if (params.lightIntensity !== undefined) state.lightIntensity = params.lightIntensity;
      if (params.intensity !== undefined) state.intensity = params.intensity;
      if (params.threshold !== undefined) state.threshold = params.threshold;
      if (params.maxBrightness !== undefined) state.maxBrightness = params.maxBrightness;
      if (params.falloffRadius !== undefined) state.falloffRadius = params.falloffRadius;
      if (params.occlusionDepthRange !== undefined) {
        state.occlusionDepthRange = params.occlusionDepthRange;
      }
      if (params.samples !== undefined) state.samples = params.samples;
      if (params.tint !== undefined) {
        state.tint = [params.tint[0], params.tint[1], params.tint[2]];
      }
      if (params.near !== undefined) state.near = params.near;
      if (params.far !== undefined) state.far = params.far;
      if (params.temporalFrameIndex !== undefined) {
        state.temporalFrameIndex = params.temporalFrameIndex;
      }
    },
    dispose() {
      cleanup();
    },
  });
}
