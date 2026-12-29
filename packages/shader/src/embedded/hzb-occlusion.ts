import gpuDrivenOcclusionCullSource from '../gpu-driven-occlusion-cull.wgsl?raw';
import hzbOcclusionDownsampleSource from '../hzb-occlusion-downsample.wgsl?raw';
import hzbOcclusionMip0Source from '../hzb-occlusion-mip0.wgsl?raw';

/** Authoritative Reverse-Z HZB occlusion pyramid + two-phase GPU compute culling shaders. */
export const HZB_OCCLUSION_MIP0_WGSL = hzbOcclusionMip0Source;
export const HZB_OCCLUSION_DOWNSAMPLE_WGSL = hzbOcclusionDownsampleSource;
export const GPU_DRIVEN_OCCLUSION_CULL_WGSL = gpuDrivenOcclusionCullSource;
