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

function rippleRecipe(): WaterFluidRecipe {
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
      travelSpeed: 0.9,
      rippleDamping: 0.02,
      rippleFoamDamping: 0.98,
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

function decodeRgba16f(bytes: Uint8Array, x: number, y: number): [number, number, number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = (y * SIZE + x) * 8;
  return [
    halfFloat.f16ToF32(view.getUint16(base, true)),
    halfFloat.f16ToF32(view.getUint16(base + 2, true)),
    halfFloat.f16ToF32(view.getUint16(base + 4, true)),
    halfFloat.f16ToF32(view.getUint16(base + 6, true)),
  ];
}

it('packs Ripple impulse elevation, foam, and antisymmetric surface slope into the kernel field texture', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const fluid = createWaterFluidKernelFeature(kernel.assets).unwrap();
  const whiteTex = kernel.assets
    .createTexture({
      width: 1,
      height: 1,
      format: gpuTextureFormatToCode('rgba8unorm'),
      usage: 0x04,
      label: 'fluid-normal-default-white',
    })
    .unwrap();
  try {
    const recipe = rippleRecipe();
    const instanceInput = {
      instanceId: 'ripple-normal-probe',
      recipeGuid: 'recipe-ripple',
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
    const primed = prepareWaterFluidFrame(instanceInput, 1, 0, 0, 0, []);
    const simFrame = prepareWaterFluidFrame(
      instanceInput,
      1,
      1 / 30,
      0,
      1,
      [
        {
          kind: 'direct',
          positionM: [0, 0, 0],
          radiusM: 3.5,
          heightDeltaM: 1.25,
          foamStrength: 0.85,
          lifetimeSeconds: 0.01,
          sequence: 1,
        },
      ],
      primed,
    );
    const admission = fluid.setFrames([simFrame]);
    expect(admission.accepted).toHaveLength(1);
    const field = fluid.field('ocean');
    if (field === undefined) throw new Error('Expected allocated fluid field for ocean');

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
    const readbackSrc = builder
      .importTexture(
        'fluid-field-readback-src',
        { format: 'rgba16float', width: SIZE, height: SIZE },
        () => field.texture,
      )
      .unwrap();
    builder
      .addReadbackPass('fluid-field-readback', {
        source: readbackSrc,
        ticketId: (f) => f.ticket,
      })
      .unwrap();
    const graph = builder.compile({ surfaceSize: { width: SIZE, height: SIZE } }).unwrap();
    graph
      .execute(kernel, {
        defaultWhiteTexture: whiteTex,
        ticket: 101,
      } as unknown as KernelStandardPipelineFrame & { ticket: number })
      .unwrap();

    const readback = (await kernel.readbackTicket(101)).unwrap();
    const center = decodeRgba16f(readback.pixels, 8, 8);
    const left = decodeRgba16f(readback.pixels, 6, 8);
    const right = decodeRgba16f(readback.pixels, 10, 8);
    const corner = decodeRgba16f(readback.pixels, 0, 0);

    expect(simFrame.steps.length).toBeGreaterThan(0);
    expect(center[0]).toBeGreaterThan(0.15);
    expect(center[1]).toBeGreaterThan(0.4);
    expect(Math.abs(corner[0])).toBeLessThan(1e-3);
    expect(corner[1]).toBeLessThan(1e-3);
    expect(Math.abs(left[2])).toBeGreaterThan(0.02);
    expect(Math.abs(right[2])).toBeGreaterThan(0.02);
    expect(Math.sign(left[2])).toBe(-Math.sign(right[2]));
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluid.dispose();
    kernel.assets.destroyTexture(whiteTex);
    kernel.dispose();
    native.destroy();
  }
});
