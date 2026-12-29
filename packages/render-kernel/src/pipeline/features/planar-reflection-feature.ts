import {
  type KernelStandardCameraInput,
  kernelMat4Invert,
} from '@forgeax/engine-shader/kernel-srp';

export type {
  InstallPlanarMipPassesOptions,
  PlanarPrefilterMipGenDesc,
  PlanarReflectionKernelFeatureHandle,
  PlanarReflectionKernelFeatureOptions,
  PlanarReflectionRuntimeParams,
} from '@forgeax/engine-shader/kernel-srp';
export {
  createPlanarMipDownsampleShader,
  createPlanarReflectionKernelFeature,
  installPlanarMipPasses,
  PLANAR_DEPTH_PREFILTER_WGSL,
  PLANAR_MIP_DOWNSAMPLE_WGSL,
  PLANAR_REFLECTION_INLINE_EXTRA_KEY,
  recordPlanarPrefilterMipPasses,
} from '@forgeax/engine-shader/srp-planar-reflection';

export function packPlanarDepthPrefilterUbo(
  out: Float32Array,
  viewProj: Float32Array,
  cameraPosition: readonly [number, number, number],
  width: number,
  height: number,
  prefilter: NonNullable<KernelStandardCameraInput['planarPrefilter']>,
): void {
  const capW = Math.max(1, width | 0);
  const capH = Math.max(1, height | 0);
  kernelMat4Invert(viewProj, out.subarray(0, 16));
  const clampedRough = Math.min(Math.max(prefilter.prefilterRoughness, 0), 0.04);
  // UE 5.9 PlanarReflectionRendering.cpp:212-213:
  // KernelRadiusY = clamp(PrefilterRoughness, 0, 0.04) * 0.5 * FilterWidth
  out[16] = cameraPosition[0] ?? 0;
  out[17] = cameraPosition[1] ?? 0;
  out[18] = cameraPosition[2] ?? 0;
  out[19] = clampedRough * 0.5 * capW;
  const nLen =
    Math.hypot(prefilter.planeNormal[0], prefilter.planeNormal[1], prefilter.planeNormal[2]) || 1;
  out[20] = prefilter.planeNormal[0] / nLen;
  out[21] = prefilter.planeNormal[1] / nLen;
  out[22] = prefilter.planeNormal[2] / nLen;
  out[23] = prefilter.planeDistance / nLen;
  out[24] = 1 / Math.max(prefilter.prefilterRoughnessDistance, 1e-4);
  out[25] = capW;
  out[26] = capH;
  out[27] = 1 / capH;
}
