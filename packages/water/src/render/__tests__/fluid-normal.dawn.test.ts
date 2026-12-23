import { halfFloat } from '@forgeax/engine-math';
import {
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { createWaterFluidKernelFeature, type WaterFluidFrameInput } from '../fluid-kernel-feature';

const SIZE = 16;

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

it('packs SampleFluidSimulation NormalRT (Normal.xz, Height_m, Foam) with antisymmetric surface slope around an impact sphere', async () => {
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
    // Cell (8, 8) center in [-8, +8] x [-8, +8] 16x16 grid is worldXZ = (+0.5, +0.5)
    const simFrame: WaterFluidFrameInput = {
      key: 'ripple-normal-probe',
      bodyGuid: 'ocean',
      centerXZ: [0, 0],
      extentXZ: [16, 16],
      resolution: [SIZE, SIZE],
      deltaSeconds: 1 / 30,
      numSubsteps: 1,
      flatRestDepthM: 2,
      useWaterInfoTexture: false,
      foamDamping: 0.95,
      impacts: [
        {
          positionM: [0.5, 2.5, 0.5],
          radiusM: 3.5,
          foamBoost: 1.2,
        },
      ],
    };
    expect(fluid.setFrames([simFrame])).toEqual({ ok: true, value: 1 });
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
    // NormalRT channels: [0] = Normal.x, [1] = Normal.z, [2] = Height_m, [3] = Foam
    const center = decodeRgba16f(readback.pixels, 8, 8);
    const left = decodeRgba16f(readback.pixels, 6, 8);
    const right = decodeRgba16f(readback.pixels, 9, 8);
    const corner = decodeRgba16f(readback.pixels, 0, 0);

    expect(fluid.inspect().instances[0]?.scheduledSubsteps).toBeGreaterThan(0);
    expect(Math.abs(center[2])).toBeGreaterThan(0.15);
    expect(center[3]).toBeGreaterThan(0.4);
    expect(Math.abs(corner[2])).toBeLessThan(1e-3);
    expect(corner[3]).toBeLessThan(1e-3);
    expect(Math.abs(left[0])).toBeGreaterThan(0.02);
    expect(Math.abs(right[0])).toBeGreaterThan(0.02);
    expect(Math.sign(left[0])).toBe(-Math.sign(right[0]));
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluid.dispose();
    kernel.assets.destroyTexture(whiteTex);
    kernel.dispose();
    native.destroy();
  }
});
