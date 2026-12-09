import {
  createKernelDeferredSsrShaders,
  createKernelDepthPyramidShaders,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  TemporalHistoryPool,
} from '@forgeax/engine-render-kernel';
import { rhi } from '@forgeax/engine-rhi-debug/webgpu-adapter';
import { describe, expect, it } from 'vitest';
import { addDepthPyramidPasses } from '../depth-pyramid/graph';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';
import { admitSsrSpatial } from '../ssr/admission';
import { addSsrSpatialGraphPasses } from '../ssr/graph';

const WIDTH = 5;
const HEIGHT = 3;

function admittedAdmission() {
  return admitSsrSpatial({
    camera: {
      projection: 'perspective',
      near: 0.1,
      far: 100,
      screenSpaceReflection: {
        maxDistance: 40,
        thickness: 0.2,
        maxRoughness: 0.6,
      },
    },
    environment: {
      lane: 'deferred',
      m0: { status: 'admitted' },
      sceneInputs: true,
      temporal: true,
      reflectionFallback: true,
      capabilities: {
        compute: true,
        storageTexture: true,
        rgba16floatRenderable: true,
        r32floatSampledStorage: true,
      },
    },
  });
}

describe('Depth pyramid + SSR spatial Browser WebGPU gate', () => {
  it('probes the real format/BGL chain and submits the odd-size spatial topology', async () => {
    const adapterResult = await rhi.requestAdapter();
    expect(adapterResult.ok).toBe(true);
    if (!adapterResult.ok) return;
    const deviceResult = await adapterResult.value.requestDevice();
    expect(deviceResult.ok).toBe(true);
    if (!deviceResult.ok) return;
    const device = deviceResult.value;

    const formatReceipt = await device.probeTextureFormatCapability();
    expect(formatReceipt.ok).toBe(true);
    if (!formatReceipt.ok) return;
    expect(formatReceipt.value).toMatchObject({
      profile: 'r32float-mip-sampled-storage',
      verdict: 'admitted',
      evidence: 'real',
    });
    expect(formatReceipt.value.stages.map((stage) => stage.stage)).toEqual([
      'texture-create',
      'mip-view',
      'sampled-storage-bind-group',
      'pipeline-bind',
      'finish',
      'submit',
      'completion',
      'readback',
    ]);
    expect(formatReceipt.value.readback?.byteLength).toBeGreaterThan(0);

    expect(admittedAdmission().status).toBe('admitted');

    const kernel = await createOwnedHeadlessKernel();
    const assets = kernel.assets;
    if (assets === undefined) throw new Error('missing kernel.assets');
    const historyPool = new TemporalHistoryPool(assets);

    try {
      const hzbShaders = createKernelDepthPyramidShaders(assets, true).unwrap();
      const ssrShaders = createKernelDeferredSsrShaders(assets, 'rgba16float', true).unwrap();
      const postSampler = assets
        .createSampler({
          minFilter: 'linear',
          magFilter: 'linear',
          mipmapFilter: 'linear',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
        })
        .unwrap();

      const graph = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const hdrColor = graph
        .createTexture('hdr-color', { format: 'rgba16float', width: WIDTH, height: HEIGHT })
        .unwrap();
      const depth = graph
        .createTexture('scene-depth', { format: 'depth32float', width: WIDTH, height: HEIGHT })
        .unwrap();
      const normal = graph
        .createTexture('gbuffer-normal', { format: 'rg32uint', width: WIDTH, height: HEIGHT })
        .unwrap();
      const fallback = graph
        .createTexture('reflection-fallback', {
          format: 'rgba16float',
          width: WIDTH,
          height: HEIGHT,
        })
        .unwrap();
      const specularResponse = graph
        .createTexture('specular-response', {
          format: 'rgba16float',
          width: WIDTH,
          height: HEIGHT,
        })
        .unwrap();
      const currentTemporal = graph
        .createTexture('scene-temporal', { format: 'rgba16float', width: WIDTH, height: HEIGHT })
        .unwrap();

      const seeded = graph.addRasterPass('seed-inputs', {
        colorAttachments: [
          { target: hdrColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          { target: normal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: fallback, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: specularResponse, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: currentTemporal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        depthAttachment: {
          target: depth,
          loadOp: 'clear',
          storeOp: 'store',
          clearDepth: 0,
        },
        encode: () => undefined,
      });
      expect(seeded.ok).toBe(true);

      const depthPyramid = addDepthPyramidPasses(graph, {
        depth,
        width: WIDTH,
        height: HEIGHT,
        paddedView: false,
        execution: 'compute',
        shaders: hzbShaders,
      });
      expect(depthPyramid.ok).toBe(true);
      if (!depthPyramid.ok) return;

      const projected = addSsrSpatialGraphPasses(graph, {
        hdrColor,
        mainDepth: depth,
        normalPacked: normal,
        reflectionFallback: fallback,
        specularResponse,
        sceneTemporal: currentTemporal,
        hzb: depthPyramid.value,
        hdrFormat: 'rgba16float',
        width: WIDTH,
        height: HEIGHT,
        historyPool,
        shaders: ssrShaders,
      });
      expect(projected.ok).toBe(true);
      if (!projected.ok) return;

      graph.addReadbackPass('present-readback', { source: hdrColor, ticketId: 1 }).unwrap();

      const compiled = graph.compile({ surfaceSize: { width: WIDTH, height: HEIGHT } });
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, WIDTH / HEIGHT, 0.1, 100, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const frame = {
        width: WIDTH,
        height: HEIGHT,
        sampleCount: 1,
        compositeOnly: false,
        postSampler,
        camera: { view, proj, viewProj, near: 0.1, far: 100, position: [0, 0, 5] },
      } as unknown as KernelStandardPipelineFrame;

      expect(compiled.value.execute(kernel, frame).ok).toBe(true);
      await kernel.onSubmittedWorkDone();

      const info = compiled.value.inspect();
      const passNames = info.passes.map((pass) => pass.name);
      expect(passNames.slice(0, 5)).toEqual([
        'seed-inputs',
        'hzb-seed',
        'hzb-reduce-1',
        'ssr-hit-color',
        'ssr-trace',
      ]);
      expect(depthPyramid.value.plan).toMatchObject({
        extent: { width: Math.floor(WIDTH / 2), height: Math.floor(HEIGHT / 2) },
        mipLevelCount: 2,
      });
      expect(info.resources.find((res) => res.name === 'hzb-furthest')).toMatchObject({
        format: 'r32float',
        width: Math.floor(WIDTH / 2),
        height: Math.floor(HEIGHT / 2),
        mipLevelCount: 2,
      });
    } finally {
      historyPool.dispose();
      kernel.dispose();
    }
  });
});
