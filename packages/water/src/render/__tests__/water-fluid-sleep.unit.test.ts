import { World } from '@forgeax/engine-ecs';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import type {
  BufferId,
  KernelAssetApi,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, WaterShallowCollider } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  prepareWaterFluidFrame,
  type WaterFluidFrame,
  type WaterFluidRecipe,
} from '../../fluid-simulation.js';
import { createWaterFluidKernelFeature } from '../fluid-kernel-feature';
import { waterShallowColliders } from '../water-fluid-sync';

function sampleRecipe(): WaterFluidRecipe {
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
    configurationVersion: 2,
    solverMode: 'shallow',
    terrainMode: 'constant-depth',
    resolution: [16, 16],
    virtualFps: 60,
    maxStepsPerFrame: 5,
    gridExtentM: [24, 24],
    waveFoam: { resolution: 16, gridExtentM: 24 },
    maxImpulses: 8,
    impulseNoiseGuid: '00000000-0000-7000-8000-000000000001',
    targets: {
      height: target('shallow-depth-bed-m'),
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

describe('Shallow water UE 5.8 idle GPU sleep and XZ collider culling', () => {
  it('gates .field GPU pass via fieldDirty so sleeping shallow-water instances run 0 GPU passes', () => {
    let textureCounter = 0;
    let shaderCounter = 0;
    const assets: KernelAssetApi = {
      createMesh: () => ok(1 as never),
      destroyMesh: () => ok(undefined),
      createTexture: () => ok(++textureCounter as TextureId),
      destroyTexture: () => ok(undefined),
      createDynamicTexture: () => ok(1 as never),
      uploadDynamicTexture: () => ok(false),
      destroyDynamicTexture: () => ok(undefined),
      createBuffer: () => ok(1 as BufferId),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
      createSampler: () => ok(1 as SamplerId),
      destroySampler: () => ok(undefined),
      registerShaderProgram: () => ok(++shaderCounter as ShaderProgramId),
      destroyShaderProgram: () => ok(undefined),
      createMaterial: () => ok(1 as never),
      destroyMaterial: () => ok(undefined),
    };

    const handle = createWaterFluidKernelFeature(assets, {
      supportsCompute: true,
      supportsStorageTexture: true,
    }).unwrap();

    const capturedComputePasses: {
      name: string;
      when?: () => boolean;
      encode: (pass: { dispatch: () => void }) => void;
      prepare?: (frame: unknown, resources: unknown) => void;
    }[] = [];
    const fakeBuilder = {
      importTexture: () => ok(1 as never),
      addComputePass: (name: string, spec: (typeof capturedComputePasses)[number]) => {
        capturedComputePasses.push({ ...spec, name });
        return ok(undefined);
      },
      addRasterPass: () => ok(undefined),
    };
    handle.feature.install(fakeBuilder as never).unwrap();

    const instanceInput = {
      instanceId: 'sleep-fluid',
      recipeGuid: 'recipe-sleep',
      recipeVersion: '1',
      recipe: sampleRecipe(),
      bodyGuid: 'body-sleep',
      bodyGeneration: 1,
      centerM: [0, 0, 0] as const,
      enabled: true,
      resetRevision: 0,
    };
    const initialFrame = prepareWaterFluidFrame(instanceInput, 1, 1 / 60, 0, 1, []);
    const warmupFrame = prepareWaterFluidFrame(instanceInput, 1, 2.5 / 60, 0, 2, [], initialFrame);
    handle.setFrames([warmupFrame]);

    const activeWarmupPasses = capturedComputePasses.filter((pass) => pass.when?.() === true);
    expect(activeWarmupPasses.map((pass) => pass.name)).toContain('kernel.water-fluid.0.field');

    const fakeResources = {
      writeUniform: () => ({ offset: 0, length: 64 }),
      beginBindingSet: () => ({ bindUniformSlice() {}, finish: () => 1 }),
      bindTexture() {},
    };
    for (const pass of activeWarmupPasses) {
      pass.prepare?.({}, fakeResources);
      pass.encode({ dispatch: vi.fn() });
    }

    const sleepingFrame = prepareWaterFluidFrame(instanceInput, 1, 4 / 60, 0, 3, [], warmupFrame);
    handle.setFrames([sleepingFrame]);
    const activeWhileSleeping = capturedComputePasses.filter((pass) => pass.when?.() === true);
    expect(activeWhileSleeping).toEqual([]);
    handle.dispose();
  });

  it('coarse-culls WaterShallowColliders outside active fluid grid XZ extents', () => {
    const world = new World();
    const makeWorldMatrix = (x: number, y: number, z: number) =>
      new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);

    const nearEntity = world
      .spawn(
        { component: WaterShallowCollider, data: { enabled: true } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 1 } },
        { component: GlobalTransform, data: { world: makeWorldMatrix(5, 0, -4) } },
      )
      .unwrap();
    world
      .spawn(
        { component: WaterShallowCollider, data: { enabled: true } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 1 } },
        { component: GlobalTransform, data: { world: makeWorldMatrix(200, 0, 200) } },
      )
      .unwrap();

    const activeFrame = {
      instance: {
        centerM: [0, 0, 0],
        recipe: { gridExtentM: [24, 24] } as unknown as WaterFluidRecipe,
      },
    } as unknown as WaterFluidFrame;

    const culled = waterShallowColliders(world, [activeFrame]);
    expect(culled.colliders).toHaveLength(1);
    expect(culled.colliders[0]?.entity).toBe(Number(nearEntity));
    expect(culled.overCapacity).toBe(0);
  });
});
