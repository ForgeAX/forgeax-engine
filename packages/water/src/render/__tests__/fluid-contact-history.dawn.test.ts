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

  let stableFieldTexture = 0;
  let initialFoam = 0;
  let previousFoam = Number.POSITIVE_INFINITY;
  try {
    for (let frame = 0; frame < 60; frame++) {
      const simFrame: WaterFluidFrameInput = {
        key: 'ocean-contact-history',
        bodyGuid: 'ocean',
        centerXZ: [0, 0],
        extentXZ: [16, 16],
        resolution: [SIZE, SIZE],
        deltaSeconds: 1 / 60,
        numSubsteps: 1,
        flatRestDepthM: 4,
        useWaterInfoTexture: false,
        foamStrength: 0,
        foamDamping: 0.996,
        impacts:
          frame === 0
            ? [
                {
                  positionM: [0.5, 8.2, 0.5],
                  radiusM: 9.0,
                  foamBoost: 1.5,
                },
              ]
            : [],
      };
      expect(fluid.setFrames([simFrame])).toEqual({ ok: true, value: 1 });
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
      // NormalRT layout: (R = Normal.x, G = Normal.z, B = Height_m, A = Foam) -> byte offset +6 for A
      const foam = halfFloat.f16ToF32(
        new DataView(img.pixels.buffer, img.pixels.byteOffset, img.pixels.byteLength).getUint16(
          (8 * SIZE + 8) * 8 + 6,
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
