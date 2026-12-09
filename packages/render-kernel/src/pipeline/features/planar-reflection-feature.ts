// Planar Reflection Composite KernelRenderFeature on KernelRenderGraph:
//   - Consumes scene HDR color, scene depth, G-Buffer normal + metal/roughness, and an
//     externally captured 2D planar reflection texture rendered from the mirrored camera.
//   - Reconstructs world position and world normal, applies Unreal/Three-style plane distance
//     fade, normal angle fade, optional shading-normal ray distortion, and Fresnel + roughness
//     energy-conserving compositing.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import {
  PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL,
  PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL,
  PLANAR_REFLECTION_COMPOSITE_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import { fogModeToCode } from '../shared-shaders.js';
import type { KernelStandardFogInput, KernelStandardPipelineFrame } from '../types.js';

export interface PlanarReflectionKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxRoughness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export interface PlanarReflectionRuntimeParams {
  readonly textureId: TextureId | undefined;
  readonly reflectedViewProj: Float32Array;
  readonly planeNormal: readonly [number, number, number];
  readonly planeDistance: number;
  readonly distortion: number;
  readonly distanceFadeStartM: number;
  readonly distanceFadeEndM: number;
  readonly angleFadeStartDegrees: number;
  readonly angleFadeEndDegrees: number;
  readonly mipLevelCount?: number | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly exposure?: number | undefined;
  readonly intensity?: number | undefined;
  readonly maxRoughness?: number | undefined;
}

export interface PlanarReflectionKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setReflection(params: PlanarReflectionRuntimeParams | undefined): void;
  dispose(): void;
}

/**
 * Creates a Planar Reflection composite `KernelRenderFeature` over `KernelRenderGraph`.
 * Samples a host-captured 2D reflection texture using G-Buffer normals, albedo, metal/roughness,
 * and `sceneDepth` with Stachowiak 2015 grazing GGX lobe filtering and display-view height fog.
 */
export function createPlanarReflectionKernelFeature(
  assets: KernelAssetApi,
  options: PlanarReflectionKernelFeatureOptions = {},
): Result<PlanarReflectionKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.planar-reflection';

  const shaderRes = assets.registerShaderProgram({
    code: PLANAR_REFLECTION_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite.msaa`,
  });
  const packedRes = assets.registerShaderProgram({
    code: PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite.packed`,
  });
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const compShader: ShaderProgramId = shaderRes.value;
  const compMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : compShader;
  const compPackedShader: ShaderProgramId = packedRes.ok ? packedRes.value : compShader;
  const linearSampler: SamplerId = samplerRes.value;

  // 3 mat4 (48) + 8 vec4 (32) = 80 floats = 320 bytes
  const uboF32 = new Float32Array(80);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  let currentParams: PlanarReflectionRuntimeParams | undefined;
  const defaultIntensity = options.intensity ?? 1.0;
  const defaultMaxRoughness = options.maxRoughness ?? 0.65;

  const packPlanarParams = (p: PlanarReflectionRuntimeParams | undefined): void => {
    if (p === undefined || p.textureId === undefined) {
      uboF32.fill(0, 52, 80);
      return;
    }
    const nLen = Math.hypot(p.planeNormal[0], p.planeNormal[1], p.planeNormal[2]) || 1;
    uboF32[52] = p.planeNormal[0] / nLen;
    uboF32[53] = p.planeNormal[1] / nLen;
    uboF32[54] = p.planeNormal[2] / nLen;
    uboF32[55] = p.planeDistance / nLen;
    uboF32[56] = Math.max(0, p.distanceFadeStartM);
    uboF32[57] = Math.max(uboF32[56] + 1e-4, p.distanceFadeEndM);
    uboF32[58] = Math.cos((Math.max(0, Math.min(90, p.angleFadeEndDegrees)) * Math.PI) / 180);
    uboF32[59] = Math.cos((Math.max(0, Math.min(90, p.angleFadeStartDegrees)) * Math.PI) / 180);
    uboF32[60] = Math.max(0, p.distortion);
    uboF32[61] = p.intensity ?? defaultIntensity;
    uboF32[62] = p.maxRoughness ?? defaultMaxRoughness;
    uboF32[63] = 1.0;
    uboF32[64] = Math.max(1, p.mipLevelCount ?? 1);
    uboF32[65] = p.exposure ?? 1.0;
    uboF32[66] = 0;
    uboF32[67] = 0;
    const fog = p.fog;
    uboF32[68] = fog?.color[0] ?? 0;
    uboF32[69] = fog?.color[1] ?? 0;
    uboF32[70] = fog?.color[2] ?? 0;
    uboF32[71] = fogModeToCode(fog?.mode);
    uboF32[72] = fog?.density ?? 0.02;
    uboF32[73] = fog?.heightFalloff ?? 0;
    uboF32[74] = fog?.near ?? 10;
    uboF32[75] = fog?.far ?? 100;
    uboF32[76] = fog?.maxOpacity ?? 1;
    uboF32[77] = 0;
    uboF32[78] = 0;
    uboF32[79] = 0;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    after: [
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
    ],
    before: [
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const deferredNormalPacked = targets.extras?.deferredGbufNormalPacked;
      const deferredAlbedo = targets.extras?.deferredGbufAlbedo;
      const deferredSpecular = targets.extras?.deferredGbufSpecular;
      const gbufNormal = targets.extras?.gbufNormal;
      const gbufMetalRough = targets.extras?.gbufMetalRough ?? targets.extras?.gbufRoughness;
      const gbufDiffuse = targets.extras?.gbufDiffuse;
      const usePacked =
        deferredNormalPacked !== undefined &&
        deferredAlbedo !== undefined &&
        deferredSpecular !== undefined;
      const useFloat =
        !usePacked &&
        gbufNormal !== undefined &&
        gbufMetalRough !== undefined &&
        gbufDiffuse !== undefined;
      if (targets.sceneDepth === undefined || (!usePacked && !useFloat)) {
        return ok(undefined);
      }
      const tex3 = usePacked ? deferredNormalPacked : gbufNormal;
      const tex4 = usePacked ? deferredAlbedo : gbufMetalRough;
      const tex7 = usePacked ? deferredSpecular : gbufDiffuse;
      if (tex3 === undefined || tex4 === undefined || tex7 === undefined) {
        return ok(undefined);
      }
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor, depthView, tex3, tex4, tex7],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const p = currentParams;
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
            kernelMat4Invert(frame.camera.view, invViewScratch);
          } else {
            invViewScratch.set(identityMat);
          }
          uboF32.set(invVpScratch, 0);
          uboF32.set(invViewScratch, 16);
          uboF32.set(p !== undefined ? p.reflectedViewProj : identityMat, 32);
          uboF32[48] = frame.camera.position[0];
          uboF32[49] = frame.camera.position[1];
          uboF32[50] = frame.camera.position[2];
          uboF32[51] =
            frame.gbufferNormalMode === 'view-packed'
              ? 1
              : frame.gbufferNormalMode === 'world'
                ? 2
                : 0;
          packPlanarParams(p);

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, tex3);
          res.bindTexture(b, 4, tex4);
          if (p !== undefined && p.textureId !== undefined) {
            b.bindTexture(5, p.textureId);
          } else {
            res.bindTexture(b, 5, srcColor);
          }
          b.bindSampler(6, linearSampler);
          res.bindTexture(b, 7, tex7);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            usePacked ? compPackedShader : frame.sampleCount === 4 ? compMsaaShader : compShader,
            bgId as BindingSetId,
          );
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
    setReflection(params) {
      currentParams = params;
    },
    dispose() {
      currentParams = undefined;
    },
  });
}
