import {
  type BufferId,
  FrameRecorder,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelOwnedAssetApi,
  KernelRenderGraphBuilder,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { addWaterSlwPasses, createWaterSlwGraphState } from '../slw-graph';

function createSlwTestKernel() {
  let nextId = 1;
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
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
  const recorder = new FrameRecorder();
  const kernel: RenderKernelExecutionTarget & {
    readonly assets: KernelAssetApi & KernelOwnedAssetApi;
    dispose(): void;
  } = {
    backendKind: 'rust-wgpu-wasm',
    supportsScene4Bgl: true,
    assets,
    beginFrame: () => {
      recorder.reset();
      return ok(recorder);
    },
    cull: () =>
      ok({
        visibleCount: 0,
        culledCount: 0,
        drawCalls: 0,
        visibleBoundsMin: [0, 0, 0],
        visibleBoundsMax: [0, 0, 0],
        visibleLights: [],
      } as KernelCullSummary),
    submitFrame: () => ok({ frameId: 1, status: 'submitted' as const, submittedCommands: 0 }),
    dispose() {},
  };
  const state = createWaterSlwGraphState(kernel.assets);
  return { kernel, state };
}

it.each([
  'rgba16float',
  'rgba32float',
] as const)('writes Deferred SLW directly into %s scene color and GBuffer', async (format) => {
  const { kernel, state } = createSlwTestKernel();
  try {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const width = 32;
    const height = 16;
    const color = graph.createTexture('hdrp-scene-color', { format, width, height }).unwrap();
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
    const prefilterTex = kernel.assets
      .createTexture({ format: 18, width: 1, height: 1, usage: 0x04 })
      .unwrap();
    const brdfTex = kernel.assets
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
    graph
      .addRasterPass('opaque-setup', {
        colorAttachments: [
          { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          { target: gbufferA, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: gbufferB, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          { target: temporal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        depthAttachment: {
          target: depth,
          loadOp: 'clear',
          storeOp: 'store',
          clearDepth: 0,
        },
        encode: () => {},
      })
      .unwrap();
    const viewBufId = kernel.assets.createBuffer({ size: 2048, usage: 0x40 }).unwrap();
    const skyBufId = kernel.assets.createBuffer({ size: 256, usage: 0x40 }).unwrap();
    const view = graph.importBuffer('view', () => viewBufId).unwrap();
    const skylight = graph.importBuffer('skylight', () => skyBufId).unwrap();

    const raster = vi.spyOn(graph, 'addRasterPass');
    const compute = vi.spyOn(graph, 'addComputePass');
    const result = addWaterSlwPasses({
      graph,
      state,
      topology: {},
      color,
      colorFormat: format,
      depth,
      opaqueTemporal: temporal,
      gbuffer: { compact: true, normal: gbufferA, material: gbufferB },
      environment: { skylight, prefilter, brdfLut },
      view,
      foamSimulation: { kind: 'no-simulation' },
      width,
      height,
    });
    expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
    if (!result.ok) return;
    expect(result.value.depth).toBe(depth);
    expect(result.value.tileList).toBeDefined();
    expect(result.value.tileIndirect).toBeDefined();
    expect(raster.mock.calls.some(([name]) => name === 'water-depth-prepass')).toBe(false);
    const inner = raster.mock.calls.find(([name]) => name === 'water-slw-inner-color')?.[1];
    expect(inner?.colorAttachments).toMatchObject([
      { target: color, loadOp: 'load' },
      { target: gbufferA, loadOp: 'load' },
      { target: gbufferB, loadOp: 'load' },
      { target: temporal, loadOp: 'load' },
    ]);
    expect(compute.mock.calls.map(([name]) => name)).toEqual(
      expect.arrayContaining(['water-tile-reset', 'water-tile-classify']),
    );
    const composite = raster.mock.calls.find(
      ([name]) => name === 'water-reflection-composite',
    )?.[1];
    expect(composite?.colorAttachments).toMatchObject([{ target: color, loadOp: 'load' }]);
    const compiled = graph.compile({ surfaceSize: { width, height } }).unwrap();
    expect(compiled.inspect().passes.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        'water-no-water-color-copy',
        'water-no-water-raw-depth',
        'water-slw-inner-color',
        'water-tile-reset',
        'water-tile-classify',
        'water-reflection-composite',
      ]),
    );
  } finally {
    state.dispose();
    kernel.dispose();
  }
});

it('writes Direct Forward SLW without water-depth-prepass and splits TAA transmission reactivity', async () => {
  const { kernel, state } = createSlwTestKernel();
  try {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const width = 32;
    const height = 16;
    const color = graph
      .createTexture('scene-color', { format: 'rgba16float', width, height })
      .unwrap();
    const depth = graph
      .createTexture('scene-depth', { format: 'depth32float-stencil8', width, height })
      .unwrap();
    const velocity = graph
      .createTexture('scene-velocity', { format: 'r32uint', width, height })
      .unwrap();
    graph
      .addRasterPass('opaque-setup', {
        colorAttachments: [
          { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          { target: velocity, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        depthAttachment: {
          target: depth,
          loadOp: 'clear',
          storeOp: 'store',
          clearDepth: 0,
        },
        encode: () => {},
      })
      .unwrap();
    const viewBufId = kernel.assets.createBuffer({ size: 2048, usage: 0x40 }).unwrap();
    const view = graph.importBuffer('view', () => viewBufId).unwrap();

    const raster = vi.spyOn(graph, 'addRasterPass');
    const copy = vi.spyOn(graph, 'addCopyTexturePass');
    const result = addWaterSlwPasses({
      graph,
      state,
      topology: { antialias: 'taa' },
      color,
      colorFormat: 'rgba16float',
      forward: true,
      depth,
      sceneVelocity: velocity,
      sceneVelocityFormat: 'r32uint',
      view,
      foamSimulation: { kind: 'no-simulation' },
      width,
      height,
    });
    expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
    if (!result.ok) return;
    expect(result.value.depth).toBe(depth);
    expect(result.value.transmissionReactivity).toBeDefined();
    const rasterNames = raster.mock.calls.map(([name]) => name);
    expect(rasterNames).not.toContain('water-depth-prepass');
    expect(rasterNames).not.toContain('water-nearest-raw-depth');
    expect(copy.mock.calls.map(([name]) => name)).not.toContain('water-depth-copy');
    expect(rasterNames.indexOf('water-opaque-motion')).toBeGreaterThanOrEqual(0);
    expect(rasterNames.indexOf('water-opaque-motion')).toBeLessThan(
      rasterNames.indexOf('water-slw-inner-color'),
    );
    expect(rasterNames.indexOf('water-slw-inner-color')).toBeLessThan(
      rasterNames.indexOf('water-transmission-reactivity'),
    );
    const inner = raster.mock.calls.find(([name]) => name === 'water-slw-inner-color')?.[1];
    expect(inner?.colorAttachments).toMatchObject([
      { target: color, loadOp: 'load' },
      { target: velocity, loadOp: 'load' },
    ]);
    expect(inner?.depthAttachment).toMatchObject({ target: depth, loadOp: 'load' });
    const compiled = graph.compile({ surfaceSize: { width, height } }).unwrap();
    expect(compiled.inspect().passes.map((p) => p.name)).toContain('water-transmission-reactivity');
  } finally {
    state.dispose();
    kernel.dispose();
  }
});
