import {
  createFroxelVolumetricFogFeature,
  FrameRecorder,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelOwnedAssetApi,
  KernelStandardSceneRenderer,
  ok,
  type RenderKernelExecutionTarget,
  resolveRenderScaledExtent,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { ANTIALIAS_FXAA, ANTIALIAS_TAA, ANTIALIAS_TSR } from '../../components/camera';
import {
  deriveVolumetricFogExtent,
  deriveVolumetricFogResolvedExtent,
  inspectVolumetricFogResources,
} from '../../volume/resources';

function createMockExecutionKernel(): {
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
} {
  let nextId = 1;
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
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
  const recorder = new FrameRecorder();
  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'rust-wgpu-native',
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
  };
  return { kernel, assets };
}

it.each([
  [ANTIALIAS_FXAA, undefined, 1280, 720, 640, 360, 320, 180],
  [ANTIALIAS_FXAA, undefined, 640, 360, 320, 180, 160, 90],
  [ANTIALIAS_TAA, 1, 1280, 720, 640, 360, 320, 180],
  [ANTIALIAS_TAA, 0.75, 1280, 720, 480, 268, 240, 134],
  [ANTIALIAS_TAA, 0.5, 1280, 720, 320, 180, 160, 90],
  [ANTIALIAS_TSR, 0.5, 1280, 720, 320, 180, 160, 90],
] as const)('compiles scene-domain fog work at temporal input extent (AA=%s scale=%s surface=%sx%s)', (_antialias, scale, surfaceWidth, surfaceHeight, gridWidth, gridHeight, resolveWidth, resolveHeight) => {
  const { kernel, assets } = createMockExecutionKernel();
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();

  const renderExtent = resolveRenderScaledExtent(surfaceWidth, surfaceHeight, scale);

  const ownerCount = 2;
  const perOwnerDepth = 64;
  const totalDepth = perOwnerDepth * ownerCount;
  const expectedFroxel = deriveVolumetricFogExtent(renderExtent, totalDepth, 4);
  const expectedResolved = deriveVolumetricFogResolvedExtent(renderExtent, 4);

  const volFog = createFroxelVolumetricFogFeature(assets, {
    enabled: true,
    logicalDepth: totalDepth,
    froxelTileSize: 4,
    historyPool: renderer.historyPool,
    initialMedia: [
      {
        boundsMin: [-2, -2, -2],
        boundsMax: [2, 2, 2],
        extinction: [0.2, 0.2, 0.2],
        albedo: [0.8, 0.8, 0.8],
        anisotropy: 0,
        maxDistance: 50,
        lightKind: 'directional',
      },
      {
        boundsMin: [3, -2, -2],
        boundsMax: [5, 2, 2],
        extinction: [0.2, 0.2, 0.2],
        albedo: [0.8, 0.8, 0.8],
        anisotropy: 0,
        maxDistance: 50,
        lightKind: 'directional',
      },
    ],
  }).unwrap();
  volFog.configureExtent(renderExtent.width, renderExtent.height, totalDepth);
  renderer.registerFeature(volFog.feature).unwrap();

  try {
    const viewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    renderer
      .renderFrame({
        width: surfaceWidth,
        height: surfaceHeight,
        camera: {
          viewProj,
          position: [0, 0, 5],
          clearColor: [0, 0, 0, 1],
        },
        lights: [],
        objects: [],
      })
      .unwrap();

    const graph = renderer.inspectGraph();
    expect(graph).toBeDefined();
    const passNames = graph?.passes.map((p) => p.name) ?? [];
    expect(passNames).toEqual(
      expect.arrayContaining([
        'volume-inject',
        'volume-integrate',
        'volume-temporal',
        'volume-composite',
      ]),
    );

    const inspected = volFog.inspect(graph);
    expect(inspected.froxelExtent).toEqual({ width: gridWidth, height: gridHeight, depth: 128 });
    expect(inspected.resolvedExtent).toEqual({
      width: resolveWidth,
      height: resolveHeight,
      depth: 1,
    });
    expect(expectedFroxel).toEqual(inspected.froxelExtent);
    expect(expectedResolved).toEqual(inspected.resolvedExtent);

    expect(graph).toBeDefined();
    if (graph === undefined) {
      throw new Error('expected compiled KernelRenderGraph inspection');
    }
    const graphFacts = inspectVolumetricFogResources(graph, { parameterBufferCount: 1 });
    expect(graphFacts.sampleCount).toBe(gridWidth * gridHeight * 128);
    expect(graphFacts.resolvedPixelCount).toBe(resolveWidth * resolveHeight);
  } finally {
    volFog.dispose();
    renderer.dispose();
  }
});
