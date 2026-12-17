import { halfFloat } from '@forgeax/engine-math';
import {
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { prepareWaterFluidFrame, type WaterFluidRecipe } from '../../index';
import { createWaterFluidKernelFeature } from '../fluid-kernel-feature';

const SIZE = 16;

function foamHistoryRecipe(): WaterFluidRecipe {
  const target = (channels: WaterFluidRecipe['targets']['height']['channels']) => ({
    format: 'rgba32float' as const,
    filter: 'linear' as const,
    address: 'clamp-to-edge' as const,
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
    resolution: [SIZE, SIZE],
    virtualFps: 60,
    maxStepsPerFrame: 4,
    gridExtentM: [16, 16],
    waveFoam: { resolution: SIZE, gridExtentM: 16 },
    maxImpulses: 8,
    impulseNoiseGuid: '00000000-0000-7000-8000-0000000000a1',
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
      travelSpeed: 0.5,
      rippleDamping: 0.05,
      rippleFoamDamping: 0.99,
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
      normalFoamAmount: 0,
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

it('retains decaying contact foam and stable field texture identity across 60 kernel graph frames', async () => {
  const errors: string[] = [];
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    validation: true,
    deviceCreated(device) {
      device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    },
  });
  const fluid = createWaterFluidKernelFeature(kernel.assets).unwrap();
  const whiteTex = kernel.assets
    .createTexture({
      width: 1,
      height: 1,
      format: gpuTextureFormatToCode('rgba8unorm'),
      usage: 0x04,
      label: 'fluid-contact-default-white',
    })
    .unwrap();
  const recipe = foamHistoryRecipe();
  const instanceInput = {
    instanceId: 'ocean-contact-history',
    recipeGuid: 'recipe-contact',
    recipeVersion: '1',
    recipe,
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    centerM: [0, 0, 0] as const,
    waveFoamCenterM: [0, 0, 0] as const,
    enabled: true,
    resetRevision: 0,
    impulseNoiseDependency: {
      guid: recipe.impulseNoiseGuid,
      kind: 'texture' as const,
      status: 'valid' as const,
    },
  };
  let submittedFrame = prepareWaterFluidFrame(instanceInput, 1, 0, 0, 0, []);
  let stableFieldTexture = 0;
  let initialFoam = 0;
  let previousFoam = Number.POSITIVE_INFINITY;
  try {
    for (let frame = 0; frame < 60; frame++) {
      const simFrame = prepareWaterFluidFrame(
        instanceInput,
        1,
        (frame + 1) / 50,
        0,
        frame + 1,
        frame === 0
          ? [
              {
                kind: 'direct',
                positionM: [0, 0, 0],
                radiusM: 4,
                heightDeltaM: 0,
                foamStrength: 0.9,
                lifetimeSeconds: 0.01,
                sequence: 1,
              },
            ]
          : [],
        submittedFrame,
      );
      submittedFrame = simFrame;
      expect(fluid.setFrames([simFrame]).accepted).toHaveLength(1);
      const field = fluid.field('ocean');
      if (field === undefined) throw new Error('Missing fluid field texture');
      if (frame === 0) stableFieldTexture = Number(field.texture);
      else expect(Number(field.texture)).toBe(stableFieldTexture);

      const builder = new KernelRenderGraphBuilder<
        KernelStandardPipelineFrame & { ticket: number }
      >();
      const dummyTargets = {
        sceneColor: builder
          .createTexture('color', { format: 'rgba16float', width: SIZE, height: SIZE })
          .unwrap(),
        sceneDepth: builder
          .createTexture('depth', { format: 'depth32float', width: SIZE, height: SIZE })
          .unwrap(),
        currentColor: builder
          .createTexture('curr', { format: 'rgba16float', width: SIZE, height: SIZE })
          .unwrap(),
      };
      fluid.feature.install(builder, dummyTargets as never).unwrap();
      const src = builder
        .importTexture(
          'contact-field-src',
          { format: 'rgba16float', width: SIZE, height: SIZE },
          () => field.texture,
        )
        .unwrap();
      const ticketId = 1000 + frame;
      builder
        .addReadbackPass('contact-field-readback', {
          source: src,
          ticketId: (f) => f.ticket,
        })
        .unwrap();
      const graph = builder.compile({ surfaceSize: { width: SIZE, height: SIZE } }).unwrap();
      graph
        .execute(kernel, {
          defaultWhiteTexture: whiteTex,
          ticket: ticketId,
        } as unknown as KernelStandardPipelineFrame & { ticket: number })
        .unwrap();

      const img = (await kernel.readbackTicket(ticketId)).unwrap();
      const foam = halfFloat.f16ToF32(
        new DataView(img.pixels.buffer, img.pixels.byteOffset, img.pixels.byteLength).getUint16(
          (8 * SIZE + 8) * 8 + 2,
          true,
        ),
      );
      if (frame === 0) {
        initialFoam = foam;
        expect(foam).toBeGreaterThan(0.4);
      } else {
        expect(foam).toBeLessThanOrEqual(previousFoam + 1e-2);
      }
      previousFoam = foam;
    }
    expect(previousFoam).toBeGreaterThan(0.1);
    expect(previousFoam).toBeLessThan(initialFoam * 0.9);
    expect(errors).toEqual([]);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluid.dispose();
    kernel.assets.destroyTexture(whiteTex);
    kernel.dispose();
    native.destroy();
  }
});
