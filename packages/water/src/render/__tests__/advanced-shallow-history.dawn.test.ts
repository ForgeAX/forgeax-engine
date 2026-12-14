import { halfFloat } from '@forgeax/engine-math';
import {
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { createWaterFluidKernelFeature, type WaterFluidGrid } from '../fluid-kernel-feature';

const SIZE = 32;

function makeShallowGrid(overrides: Partial<WaterFluidGrid> = {}): WaterFluidGrid {
  return {
    id: 'coast-shallow',
    bodyGuid: 'coast',
    generation: 1,
    reset: false,
    resolution: [SIZE, SIZE],
    centerXZ: [0, 0],
    extentXZ: [SIZE, SIZE],
    levelY: 0,
    useBed: false,
    restDepthM: 12,
    steps: 2,
    dt: 1 / 30,
    gravity: 9.81,
    velocityLossPerSecond: 0.05,
    maximumVelocity: 12,
    dryDepthM: 0.005,
    maximumDepthM: 64,
    foamInjectionPerSecond: 0.4,
    foamSpeed: 1.5,
    foamSlopeMinimum: 0.1,
    foamSlopeRange: 0.5,
    foamLossPerSecond: 0.3,
    impulses: [],
    sources: [],
    bake: true,
    colliders: [],
    ...overrides,
  };
}

function readRgba16fGrid(bytes: Uint8Array, width: number, height: number): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(width * height * 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = halfFloat.f16ToF32(view.getUint16(i * 2, true));
  }
  return out;
}

it('keeps a moving shallow-water grid and rigid-body hull bounded across travel, turn, stop, and reset', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const fluid = createWaterFluidKernelFeature(kernel.assets).unwrap();
  const whiteTex = kernel.assets
    .createTexture({
      width: 1,
      height: 1,
      format: gpuTextureFormatToCode('rgba8unorm'),
      usage: 0x04,
      label: 'shallow-history-default-white',
    })
    .unwrap();
  try {
    let centerX = 0;
    let centerZ = 0;
    const totalFrames = 30;
    for (let frame = 0; frame < totalFrames; frame++) {
      const moving = frame >= 6 && frame < 18;
      if (moving) {
        centerX += 1;
        if (frame >= 12) centerZ += 1;
      }
      const isReset = frame === 24;
      const afterReset = frame >= 24;
      const grid = makeShallowGrid({
        reset: isReset,
        centerXZ: [centerX, centerZ],
        colliders: afterReset
          ? []
          : [
              {
                centerXZ: [centerX, centerZ],
                halfExtentXZ: [2, 3],
                bottomY: -0.15,
                topY: 1.5,
                round: true,
              },
            ],
      });
      const admission = fluid.setFrames([], undefined, [grid]);
      expect(admission.acceptedGrids).toEqual(['coast-shallow']);
      const field = fluid.field('coast');
      const bake = fluid.bake('coast-shallow');
      if (field === undefined || bake === undefined) {
        throw new Error('Expected allocated shallow field and bake textures');
      }

      const builder = new KernelRenderGraphBuilder<
        KernelStandardPipelineFrame & { fieldTicket: number; bakeTicket: number }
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
      const fieldSrc = builder
        .importTexture(
          'shallow-field-src',
          { format: 'rgba16float', width: SIZE, height: SIZE },
          () => field.texture,
        )
        .unwrap();
      const bakeSrc = builder
        .importTexture(
          'shallow-bake-src',
          { format: 'rgba16float', width: SIZE, height: SIZE },
          () => bake.grid,
        )
        .unwrap();
      builder
        .addReadbackPass('shallow-field-readback', {
          source: fieldSrc,
          ticketId: (f) => f.fieldTicket,
        })
        .unwrap();
      builder
        .addReadbackPass('shallow-bake-readback', {
          source: bakeSrc,
          ticketId: (f) => f.bakeTicket,
        })
        .unwrap();
      const graph = builder.compile({ surfaceSize: { width: SIZE, height: SIZE } }).unwrap();
      const fieldTicket = 2000 + frame * 2;
      const bakeTicket = fieldTicket + 1;
      graph
        .execute(kernel, {
          defaultWhiteTexture: whiteTex,
          fieldTicket,
          bakeTicket,
        } as unknown as KernelStandardPipelineFrame & { fieldTicket: number; bakeTicket: number })
        .unwrap();

      if (frame === 5 || frame === 17 || frame === totalFrames - 1) {
        const fieldBytes = (await kernel.readbackTicket(fieldTicket)).unwrap().pixels;
        const bakeBytes = (await kernel.readbackTicket(bakeTicket)).unwrap().pixels;
        const fieldFloats = readRgba16fGrid(fieldBytes, SIZE, SIZE);
        const bakeFloats = readRgba16fGrid(bakeBytes, SIZE, SIZE);

        let maxElevation = 0;
        let totalVolume = 0;
        for (let i = 0; i < SIZE * SIZE; i++) {
          const elevation = fieldFloats[i * 4] as number;
          const depth = bakeFloats[i * 4 + 1] as number;
          expect(Number.isFinite(elevation)).toBe(true);
          expect(Number.isFinite(depth)).toBe(true);
          maxElevation = Math.max(maxElevation, Math.abs(elevation));
          totalVolume += depth;
        }
        expect(maxElevation).toBeLessThan(8.0);
        if (frame === totalFrames - 1) {
          // After reset at frame 24 without colliders, the grid returns cleanly to rest depth (12m).
          expect(maxElevation).toBeLessThan(1e-2);
          expect(totalVolume / (SIZE * SIZE)).toBeCloseTo(12, 2);
        } else {
          // Submerged hull displaces water under its footprint while keeping total volume bounded.
          const centerDepth = bakeFloats[((SIZE / 2) * SIZE + SIZE / 2) * 4 + 1] as number;
          expect(centerDepth).toBeLessThan(12);
        }
      }
    }
    expect(fluid.inspect().restarts).toBe(2);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluid.dispose();
    kernel.assets.destroyTexture(whiteTex);
    kernel.dispose();
    native.destroy();
  }
});
