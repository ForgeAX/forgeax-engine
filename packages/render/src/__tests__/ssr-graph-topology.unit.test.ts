import {
  createKernelDeferredSsrShaders,
  createKernelDepthPyramidShaders,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
  ok,
  type ShaderProgramId,
  TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { addDepthPyramidPasses } from '../depth-pyramid/graph';
import { admitSsrSpatial } from '../ssr/admission';
import { addSsrSpatialGraphPasses, buildSsrTracePlan } from '../ssr/graph';

function createMockKernelAssets(): KernelAssetApi & KernelOwnedAssetApi {
  let nextId = 1;
  return {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(undefined),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
}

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

describe('SSR KernelRenderGraph spatial topology', () => {
  it('declares ordered HZB + previous-frame SSR passes with per-mip accesses and history slots', () => {
    const admission = admittedAdmission();
    expect(admission.status).toBe('admitted');

    const assets = createMockKernelAssets();
    const historyPool = new TemporalHistoryPool(assets);

    try {
      const hzbShaders = createKernelDepthPyramidShaders(assets, true).unwrap();
      const ssrShaders = createKernelDeferredSsrShaders(assets, 'rgba16float', true).unwrap();
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();

      const hdrColor = builder
        .createTexture('hdr-color', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      const mainDepth = builder
        .createTexture('scene-depth', { format: 'depth32float', width: 16, height: 12 })
        .unwrap();
      const normalPacked = builder
        .createTexture('gbuffer-normal', { format: 'rg32uint', width: 16, height: 12 })
        .unwrap();
      const reflectionFallback = builder
        .createTexture('reflection-fallback', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      const specularResponse = builder
        .createTexture('specular-response', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      const sceneTemporal = builder
        .createTexture('scene-temporal', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();

      builder
        .addRasterPass('seed-gbuffer', {
          colorAttachments: [
            { target: hdrColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
            { target: normalPacked, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            {
              target: reflectionFallback,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
            {
              target: specularResponse,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
            { target: sceneTemporal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          depthAttachment: {
            target: mainDepth,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 0,
          },
          encode: () => undefined,
        })
        .unwrap();

      const hzb = addDepthPyramidPasses(builder, {
        depth: mainDepth,
        width: 16,
        height: 12,
        paddedView: true,
        execution: 'compute',
        shaders: hzbShaders,
      }).unwrap();

      expect(hzb.plan.extent).toEqual({ width: 8, height: 8 });
      expect(hzb.plan.mipLevelCount).toBe(4);

      addSsrSpatialGraphPasses(builder, {
        hdrColor,
        mainDepth,
        normalPacked,
        reflectionFallback,
        specularResponse,
        sceneTemporal,
        hzb,
        hdrFormat: 'rgba16float',
        width: 16,
        height: 12,
        historyPool,
        shaders: ssrShaders,
      }).unwrap();

      const out = builder
        .importTexture(
          'present-out',
          { format: 'rgba16float', width: 16, height: 12 },
          () => 0 as never,
        )
        .unwrap();
      builder.addCopyTexturePass('present', { source: hdrColor, destination: out }).unwrap();

      const compiled = builder.compile({ surfaceSize: { width: 16, height: 12 } }).unwrap();
      const info = compiled.inspect();
      const names = info.passes.map((pass) => pass.name);

      expect(names).toEqual([
        'seed-gbuffer',
        'hzb-seed',
        'hzb-reduce-1',
        'hzb-reduce-2',
        'hzb-reduce-3',
        'ssr-hit-color',
        'ssr-trace',
        'ssr-temporal',
        'ssr-reflection-mip-1',
        'ssr-reflection-mip-2',
        'ssr-reflection-mip-3',
        'ssr-compose',
        'ssr-scene-color-history',
        'present',
      ]);

      const hzbResource = info.resources.find((tex) => tex.name === 'hzb-furthest');
      expect(hzbResource).toMatchObject({
        format: 'r32float',
        width: 8,
        height: 8,
        mipLevelCount: 4,
      });

      expect(info.resources.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          'ssr-hit-color',
          'ssr-trace',
          'ssr-hit-reactivity',
          'ssr-resolved',
          'ssr-scene-color-history-read',
          'ssr-scene-color-history-write',
          'ssr-history-read',
          'ssr-history-write',
          'ssr-surface-read',
          'ssr-surface-write',
        ]),
      );

      expect(names.indexOf('hzb-reduce-3')).toBeLessThan(names.indexOf('ssr-trace'));
      expect(names.indexOf('ssr-trace')).toBeLessThan(names.indexOf('ssr-temporal'));
      expect(names.indexOf('ssr-temporal')).toBeLessThan(names.indexOf('ssr-compose'));
      expect(names.indexOf('ssr-compose')).toBeLessThan(names.indexOf('ssr-scene-color-history'));
    } finally {
      historyPool.dispose();
    }
  });

  it('derives half-res and full-res trace plans from quality budgets', () => {
    expect(
      buildSsrTracePlan({
        resolutionScale: 0.5,
        hizIterations: 32,
        linearIterations: 512,
        refineSteps: 4,
      }),
    ).toEqual({
      resolution: 'half',
      hizIterations: 32,
      linearIterations: 512,
      refineSteps: 4,
    });
    expect(buildSsrTracePlan()).toEqual({
      resolution: 'full',
      hizIterations: 64,
      linearIterations: 1024,
      refineSteps: 5,
    });
  });
});
