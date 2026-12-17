import {
  type BufferId,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { prepareWaterFluidFrame, type WaterFluidRecipe } from '../../index';
import {
  createWaterFluidKernelFeature as createWaterFluidKernelSimFeature,
  resolveWaterFluidExecutionMode,
  WATER_FLUID_BAKE_RASTER_PASS,
  WATER_FLUID_PACK_RASTER_PASS,
  WATER_FLUID_RIPPLE_RASTER_PASS,
  WATER_FLUID_SHALLOW_RASTER_PASS,
} from '../fluid-kernel-feature';

function recipe(): WaterFluidRecipe {
  const target = (channels: WaterFluidRecipe['targets']['height']['channels']) => ({
    format: 'rgba16float' as const,
    filter: 'linear' as const,
    address: 'repeat' as const,
    origin: 'top-left' as const,
    channels,
    clear: [0, 0, 0, 1] as const,
  });
  return {
    kind: 'water-simulation-recipe',
    system: 'fluid-simulation',
    configurationVersion: 1,
    solverMode: 'ripple',
    terrainMode: 'constant-depth',
    resolution: [16, 16],
    virtualFps: 60,
    maxStepsPerFrame: 5,
    gridExtentM: [24, 24],
    waveFoam: { resolution: 16, gridExtentM: 24 },
    maxImpulses: 8,
    impulseNoiseGuid: '00000000-0000-7000-8000-000000000001',
    targets: {
      height: target('ripple-height-m'),
      velocity: target('velocity-xz-m/s'),
      normalHeight: target('normal-xz-height-m'),
      forces: target('height-foam-mask'),
      velocityForces: target('velocity-xz-m/s'),
      wave: target('wave-foam'),
      foam: target('foam'),
    },
    injectionLimits: {
      heightDeltaM: { encodedRange: [-2, 2], unit: 'm' },
      foamStrength: { encodedRange: [0, 4], unit: 'unitless' },
    },
    parameters: {
      travelSpeed: 0.95,
      rippleDamping: 0.01,
      rippleFoamDamping: 0.998,
      rippleFoamErasure: 0.1,
      fluidDampingPerSecond: 0.1,
      gravityMPerSecSquared: 9.8,
      shallowEdgeLengthM: 0.001,
      shallowFadingBackPerSecond: 0.25,
      terrainUseWaterDepthOnly: 0,
      shallowFoamFadePerSecond: 2,
      shallowFoamInjection: 0.5,
      shallowVelocityForFoamMPerSecond: 1.28,
      shallowFoamSlopeMinimum: 0.5,
      shallowFoamSlopeRange: 0.05,
      shallowNormalHeightScale: 5,
      constantWaterDepthM: 2,
      evaporationMPerSecond: 0,
      maskThreshold: 0.5,
      normalHeightScale: 1,
      waveNormalAmount: 10,
      waveNormalBias: 0,
      waveMinimumHeightM: 0.48,
      normalDefaultDepthM: 0,
      normalFoamAmount: 0.01,
      normalFoamHeightScale: 16,
      normalEdgeFalloff: 0.2,
      waveHeightDivisorM: 0.48,
      waveEdgeFalloff: 0.2,
      waveTimeBiasSeconds: 0,
      foamFadePerFrame: 0.006,
      foamDiffusion: 0.5,
      foamEdgeFalloff: 0.2,
      foamWetPerMeter: 2,
      foamWetFadePerFrame: 0.001,
      foamToneMapDensity: 0.1,
    },
    shallowFoamEnabled: true,
    foamEnabled: true,
    materialGuids: [],
    textureGuids: [],
  };
}

it('selects compute, WebGL2 float raster fallback, or disabled for Water Fluid simulation', () => {
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: true,
    }),
  ).toBe('compute');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: true,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: false,
    }),
  ).toBe('disabled');
});

it.each([
  {
    rgba32floatRenderable: true,
    expectedFormat: 'rgba32float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA32_FLOAT,
  },
  {
    rgba32floatRenderable: false,
    expectedFormat: 'rgba16float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA16_FLOAT,
  },
])('runs Water Fluid kernel feature in non-compute raster mode ($expectedFormat) with zero STORAGE_BINDING and ping-pong separation', ({
  rgba32floatRenderable,
  expectedFormat,
  expectedCode,
}) => {
  const registeredShaders: { label?: string; code: string; compute?: string }[] = [];
  const createdTextures: { label?: string; format: number; usage: number }[] = [];
  let nextId = 1;
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: (desc) => {
      createdTextures.push({ label: desc.label, format: desc.format, usage: desc.usage });
      return ok(nextId++ as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc) => {
      registeredShaders.push({
        label: desc.label,
        code: desc.code ?? '',
        compute: desc.computeEntryPoint,
      });
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelSimFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable,
    rgba16floatRenderable: true,
  }).unwrap();
  try {
    expect(handle.mode).toBe('raster');
    expect(handle.inspect().mode).toBe('raster');
    expect(handle.inspect().stateFormat).toBe(expectedFormat);

    // Zero compute shaders and zero texture_storage_2d in WebGL2 raster mode.
    expect(registeredShaders.length).toBeGreaterThan(0);
    expect(registeredShaders.some((s) => s.compute !== undefined)).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('@compute'))).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('texture_storage_2d'))).toBe(false);

    const fluidRecipe = { ...recipe(), resolution: [16, 16] as const, foamEnabled: false };
    const simFrame = prepareWaterFluidFrame(
      {
        instanceId: 'fluid-raster-test',
        recipeGuid: 'recipe-raster',
        recipeVersion: '1',
        recipe: fluidRecipe,
        bodyGuid: 'body-raster-1',
        bodyGeneration: 1,
        centerM: [0, 0, 0] as const,
        waveFoamCenterM: [0, 0, 0] as const,
        enabled: true,
        resetRevision: 0,
        impulseNoiseDependency: {
          guid: fluidRecipe.impulseNoiseGuid,
          kind: 'texture',
          status: 'valid' as const,
        },
      },
      1,
      1 / 30,
      0,
      0,
      [],
    );
    const setRes = handle.setFrames([simFrame]);
    expect(setRes.accepted).toHaveLength(1);
    expect(setRes.refused).toEqual([]);

    // Every allocated fluid state & field texture has ZERO STORAGE_BINDING (0x08) and has RENDER_ATTACHMENT (0x10).
    expect(createdTextures.length).toBeGreaterThanOrEqual(3);
    for (const tex of createdTextures) {
      expect(tex.usage & 0x08, `${tex.label} must not request STORAGE_BINDING`).toBe(0);
      expect(tex.usage & 0x10, `${tex.label} must request RENDER_ATTACHMENT`).toBe(0x10);
    }
    const stateTextures = createdTextures.filter((t) => t.label?.includes('.state'));
    expect(stateTextures.length).toBeGreaterThanOrEqual(2);
    for (const st of stateTextures) {
      expect(st.format).toBe(expectedCode);
    }

    // Compile into a KernelRenderGraph and verify zero compute passes + ping-pong separation.
    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const rasterSpy = vi.spyOn(graph, 'addRasterPass');
    const dummyTargets = {
      sceneColor: graph
        .createTexture('color', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
      sceneDepth: graph
        .createTexture('depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap(),
      currentColor: graph
        .createTexture('curr', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
    };
    expect(handle.feature.install(graph, dummyTargets as never).ok).toBe(true);
    expect(computeSpy).not.toHaveBeenCalled();

    const rasterNames = rasterSpy.mock.calls.map(([name]) => name);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_RIPPLE_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_SHALLOW_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_PACK_RASTER_PASS))).toBe(true);
    expect(rasterNames.some((n) => n.startsWith(WATER_FLUID_BAKE_RASTER_PASS))).toBe(true);

    // No raster pass reads any texture it writes as a color attachment (zero WebGL2 feedback loop).
    for (const [passName, desc] of rasterSpy.mock.calls) {
      const writeTargets = new Set(desc.colorAttachments.map((att) => att.target));
      for (const readRef of desc.reads ?? []) {
        const readTarget =
          typeof readRef === 'object' && 'texture' in readRef ? readRef.texture : readRef;
        expect(
          writeTargets.has(readTarget as never),
          `${passName} must not read and write the same ping-pong texture`,
        ).toBe(false);
      }
    }
  } finally {
    handle.dispose();
  }
});

it('disables Water Fluid cleanly when neither compute nor float render targets are supported', () => {
  let shaderCount = 0;
  let texCount = 0;
  const assets: KernelAssetApi = {
    createMesh: () => ok(1 as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => {
      texCount += 1;
      return ok(texCount as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(1 as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(1 as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(1 as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => {
      shaderCount += 1;
      return ok(shaderCount as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(1 as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelSimFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable: false,
    rgba16floatRenderable: false,
  }).unwrap();
  expect(handle.mode).toBe('disabled');
  expect(shaderCount).toBe(0);
  expect(texCount).toBe(0);

  const fluidRecipe = { ...recipe(), resolution: [16, 16] as const, foamEnabled: false };
  const simFrame = prepareWaterFluidFrame(
    {
      instanceId: 'fluid-disabled-test',
      recipeGuid: 'recipe-disabled',
      recipeVersion: '1',
      recipe: fluidRecipe,
      bodyGuid: 'body-disabled-1',
      bodyGeneration: 1,
      centerM: [0, 0, 0] as const,
      waveFoamCenterM: [0, 0, 0] as const,
      enabled: true,
      resetRevision: 0,
      impulseNoiseDependency: {
        guid: fluidRecipe.impulseNoiseGuid,
        kind: 'texture',
        status: 'valid' as const,
      },
    },
    1,
    1 / 30,
    0,
    0,
    [],
  );
  const setRes = handle.setFrames([simFrame]);
  expect(setRes.accepted).toEqual([]);
  expect(setRes.refused).toEqual([
    { instanceId: 'fluid-disabled-test', reason: 'capability-unsupported' },
  ]);
  handle.dispose();
});
