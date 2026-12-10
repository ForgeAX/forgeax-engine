import {
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { rhi } from '@forgeax/engine-rhi-debug/null-adapter';
import { describe, expect, it, vi } from 'vitest';
import { CurrentOcclusionDepth } from '../depth-pyramid/current-occlusion';
import { addDepthPyramidPasses, planPaddedViewDepthPyramid } from '../depth-pyramid/graph';
import {
  createDepthPyramidShaders,
  DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
} from '../depth-pyramid/programs';
import { addFragmentDepthPyramidPasses } from '../depth-pyramid/raster';

function createMockKernelAssets(): KernelAssetApi {
  let nextId = 1;
  return {
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createTexture: () => ok(nextId++ as never),
    writeTexture: () => ok(undefined),
    destroyTexture: () => ok(undefined),
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => ok(undefined),
  } as unknown as KernelAssetApi;
}

describe('Depth pyramid program lifetime and portable fragment fallback', () => {
  it('registers compute and portable fragment programs from single-authority WGSL', () => {
    const assets = createMockKernelAssets();
    const computeShaders = createDepthPyramidShaders(assets, true).unwrap();
    expect(computeShaders.seedFurthestCompute).toBeGreaterThan(0);
    expect(computeShaders.seedFurthestMsaaCompute).toBeGreaterThan(0);
    expect(computeShaders.reduceFurthestCompute).toBeGreaterThan(0);
    expect(computeShaders.seedFurthestFragment).toBeGreaterThan(0);
    expect(computeShaders.reduceFurthestFragment).toBeGreaterThan(0);

    const fragOnlyShaders = createDepthPyramidShaders(assets, false).unwrap();
    expect(fragOnlyShaders.seedFurthestCompute).toBe(0);
    expect(fragOnlyShaders.reduceFurthestCompute).toBe(0);
    expect(fragOnlyShaders.seedFurthestFragment).toBeGreaterThan(0);
    expect(fragOnlyShaders.seedFurthestPaddedFragment).toBeGreaterThan(0);
    expect(fragOnlyShaders.reduceFurthestFragment).toBeGreaterThan(0);

    expect(DEPTH_PYRAMID_SEED_COMPUTE_WGSL).toContain('depth_pyramid_seed_furthest');
    expect(DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL).toContain('depth_pyramid_reduce_furthest');
    expect(DEPTH_PYRAMID_SEED_FRAGMENT_WGSL).toContain(
      'depth_pyramid_seed_furthest_padded_fragment',
    );
    expect(DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL).toContain('depth_pyramid_reduce_furthest_fragment');
  });

  it('compiles portable fragment HZB passes on KernelRenderGraph when compute is unavailable', () => {
    const assets = createMockKernelAssets();
    const shaders = createDepthPyramidShaders(assets, false).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 9, height: 5 })
      .unwrap();
    builder
      .addRasterPass('depth-init', {
        colorAttachments: [],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode: () => undefined,
      })
      .unwrap();

    const hzb = addFragmentDepthPyramidPasses(builder, {
      depth,
      width: 9,
      height: 5,
      paddedView: true,
      shaders,
    }).unwrap();

    expect(hzb.plan.extent).toEqual({ width: 8, height: 4 });
    expect(hzb.plan.mipLevelCount).toBe(4);

    const compiled = builder.compile({ surfaceSize: { width: 9, height: 5 } }).unwrap();
    const info = compiled.inspect();
    expect(info.passes.map((p) => p.name)).toEqual([
      'depth-init',
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-1-publish',
      'hzb-reduce-2',
      'hzb-reduce-3',
      'hzb-reduce-3-publish',
    ]);
    for (const pass of info.passes.slice(1)) {
      expect(pass.kind).toBe(pass.name.endsWith('-publish') ? 'copy-texture' : 'raster');
    }
  });

  it('reuses CurrentOcclusionDepth across identical plans and disposes on resize or retirement', async () => {
    const adapter = (await rhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice()).unwrap();
    const destroySpy = vi.spyOn(device, 'destroyTexture');
    const occlusion = new CurrentOcclusionDepth();

    const planA = planPaddedViewDepthPyramid({ width: 16, height: 12 });
    const texA1 = occlusion.ensure(device, planA);
    const texA2 = occlusion.ensure(device, planA);
    expect(texA1).toBeDefined();
    expect(texA2).toBe(texA1);
    expect(occlusion.view).toBeDefined();
    expect(destroySpy).toHaveBeenCalledTimes(0);

    const planB = planPaddedViewDepthPyramid({ width: 32, height: 24 });
    const texB = occlusion.ensure(device, planB);
    expect(texB).toBeDefined();
    expect(texB).not.toBe(texA1);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    occlusion.dispose();
    expect(occlusion.view).toBeUndefined();
    expect(destroySpy).toHaveBeenCalledTimes(2);
  });

  it('adds compute HZB passes with subresource-aliased mip levels when compute is enabled', () => {
    const assets = createMockKernelAssets();
    const shaders = createDepthPyramidShaders(assets, true).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 16, height: 16 })
      .unwrap();
    builder
      .addRasterPass('depth-init', {
        colorAttachments: [],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode: () => undefined,
      })
      .unwrap();

    addDepthPyramidPasses(builder, {
      depth,
      width: 16,
      height: 16,
      execution: 'compute',
      shaders,
    }).unwrap();

    const compiled = builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    const info = compiled.inspect();
    expect(info.passes.slice(1).every((p) => p.kind === 'compute')).toBe(true);
  });
});
