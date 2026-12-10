import {
  type BufferId,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  KernelRenderGraphBuilder,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { RenderInspection } from '../../render-contract';
import { inspectWaterGraphFromKernel, inspectWaterRenderCapabilities } from '../capabilities';
import { addWaterSlwPasses, createWaterSlwGraphState } from '../slw-graph';

function createMockAssets(): KernelAssetApi & KernelOwnedAssetApi {
  let nextId = 1;
  return {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
}

function makeInspection(
  waterGraph: ReturnType<typeof inspectWaterGraphFromKernel>,
  features: readonly string[] = [],
): RenderInspection {
  return {
    state: 'alive',
    frame: { frameId: 12, deviceGeneration: 1 },
    features,
    waterGraph,
    reflectionProbes: { reflectionFallback: { source: 'skylight', state: 'active' } },
  } as unknown as RenderInspection;
}

describe('Water graph capability facts (KernelRenderGraph)', () => {
  it.each([
    { supportsCompute: true, expectedTiled: true },
    { supportsCompute: false, expectedTiled: false },
  ])('inspects Deferred SLW capabilities on supportsCompute=$supportsCompute', ({
    supportsCompute,
    expectedTiled,
  }) => {
    const assets = createMockAssets();
    const state = createWaterSlwGraphState(assets, { supportsCompute });
    try {
      const graph = new KernelRenderGraphBuilder<undefined>();
      const width = 32;
      const height = 16;
      const color = graph
        .createTexture('hdrp-scene-color', { format: 'rgba16float', width, height })
        .unwrap();
      const depth = graph
        .createTexture('hdrp-depth', { format: 'depth32float-stencil8', width, height })
        .unwrap();
      const gbufferA = graph
        .createTexture('gbuffer-normal-roughness', { format: 'r32uint', width, height })
        .unwrap();
      const gbufferB = graph
        .createTexture('gbuffer-dielectric-specular', { format: 'r32uint', width, height })
        .unwrap();
      const temporal = graph
        .createTexture('standard-scene-temporal', { format: 'rgba16float', width, height })
        .unwrap();
      const prefilterTex = assets
        .createTexture({ format: 18, width: 1, height: 1, usage: 0x04 })
        .unwrap();
      const brdfTex = assets
        .createTexture({ format: 18, width: 1, height: 1, usage: 0x04 })
        .unwrap();
      const prefilter = graph
        .importTexture(
          'sky-prefilter',
          { format: 'rgba8unorm', width: 1, height: 1 },
          () => prefilterTex,
        )
        .unwrap();
      const brdfLut = graph
        .importTexture('brdf-lut', { format: 'rgba8unorm', width: 1, height: 1 }, () => brdfTex)
        .unwrap();
      const viewBufId = assets.createBuffer({ size: 2048, usage: 0x40 }).unwrap();
      const skyBufId = assets.createBuffer({ size: 256, usage: 0x40 }).unwrap();
      const view = graph.importBuffer('view', () => viewBufId).unwrap();
      const skylight = graph.importBuffer('skylight', () => skyBufId).unwrap();

      graph
        .addRasterPass('opaque-setup', {
          colorAttachments: [
            { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
            { target: gbufferA, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            { target: gbufferB, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            { target: temporal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode: () => {},
        })
        .unwrap();

      addWaterSlwPasses({
        graph,
        state,
        topology: { supportsCompute },
        color,
        colorFormat: 'rgba16float',
        depth,
        opaqueTemporal: temporal,
        gbuffer: { compact: true, normal: gbufferA, material: gbufferB },
        environment: { skylight, prefilter, brdfLut },
        view,
        foamSimulation: { kind: 'no-simulation' },
        width,
        height,
      }).unwrap();

      const compiled = graph.compile({ surfaceSize: { width, height } }).unwrap();
      const waterGraph = inspectWaterGraphFromKernel(compiled.inspect());
      const caps = inspectWaterRenderCapabilities(makeInspection(waterGraph));

      expect(caps.singleLayerOptics).toBe(true);
      expect(caps.noWaterSceneCopy).toBe(true);
      expect(caps.waterSurfaceDepthNormalVelocity).toBe(true);
      expect(caps.waterSurfaceTiledClassification).toBe(expectedTiled);
      expect(caps.waterSurfaceSsr).toBe(false);
      expect(caps.skyReflection).toBe(true);
    } finally {
      state.dispose();
    }
  });

  it('detects both compute and WebGL2 raster fallback modes for Fluid Simulation and WaterInfo', () => {
    const graphRaster = new KernelRenderGraphBuilder<undefined>();
    const fluidField = graphRaster
      .createTexture('water-fluid-field', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const infoTex = graphRaster
      .createTexture('water-info-published', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const bedTex = graphRaster
      .createTexture('water-info-bed', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    graphRaster
      .addRasterPass('water-fluid-pack-raster.0', {
        colorAttachments: [
          { target: fluidField, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        encode: () => {},
      })
      .unwrap();
    graphRaster
      .addRasterPass('water-info-merge-raster.0.rgba16f', {
        colorAttachments: [
          { target: infoTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: bedTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        encode: () => {},
      })
      .unwrap();

    const rasterCompiled = graphRaster.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
    const rasterCaps = inspectWaterRenderCapabilities(
      makeInspection(inspectWaterGraphFromKernel(rasterCompiled.inspect()), [
        'water-info-producer',
      ]),
    );
    expect(rasterCaps.fluidSimulation).toBe(true);
    expect(rasterCaps.fluidExecutionMode).toBe('raster');
    expect(rasterCaps.waterInfo).toEqual({
      available: true,
      active: true,
      execution: 'produced',
    });

    const graphCompute = new KernelRenderGraphBuilder<undefined>();
    const computeField = graphCompute
      .createTexture('kernel.water-fluid.0.field', {
        format: 'rgba16float',
        width: 32,
        height: 32,
        usage: 0x04 | 0x08,
      })
      .unwrap();
    graphCompute
      .addComputePass('kernel.water-fluid.0.field', {
        textureWrites: [computeField],
        encode: () => {},
      })
      .unwrap();
    const computeCompiled = graphCompute
      .compile({ surfaceSize: { width: 32, height: 32 } })
      .unwrap();
    const computeCaps = inspectWaterRenderCapabilities(
      makeInspection(inspectWaterGraphFromKernel(computeCompiled.inspect())),
    );
    expect(computeCaps.fluidSimulation).toBe(true);
    expect(computeCaps.fluidExecutionMode).toBe('compute');
  });

  it('rejects empty or unconnected graphs without reporting false fluid/SLW capabilities', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const color = graph
      .createTexture('hdrp-scene-color', { format: 'rgba16float', width: 16, height: 16 })
      .unwrap();
    graph
      .addRasterPass('opaque-only', {
        colorAttachments: [
          { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        encode: () => {},
      })
      .unwrap();
    const compiled = graph.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    const caps = inspectWaterRenderCapabilities(
      makeInspection(inspectWaterGraphFromKernel(compiled.inspect())),
    );
    expect(caps.singleLayerOptics).toBe(false);
    expect(caps.noWaterSceneCopy).toBe(false);
    expect(caps.fluidSimulation).toBe(false);
    expect(caps.fluidExecutionMode).toBe('disabled');
    expect(caps.oceanFft).toBe(false);
  });
});
