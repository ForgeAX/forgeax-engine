import { World } from '@forgeax/engine-ecs';
import { createSphereGeometry } from '@forgeax/engine-geometry';
import {
  Atmosphere,
  AUTO_EXPOSURE_MIDDLE_GREY,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function sampleRgbaPatch(
  bytes: Uint8Array,
  bytesPerRow: number,
  isBgra: boolean,
  cx: number,
  cy: number,
  radius = 3,
): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      const idx = y * bytesPerRow + x * 4;
      const c0 = bytes[idx] ?? 0;
      const c1 = bytes[idx + 1] ?? 0;
      const c2 = bytes[idx + 2] ?? 0;
      r += isBgra ? c2 : c0;
      g += c1;
      b += isBgra ? c0 : c2;
      count += 1;
    }
  }
  return [r / count, g / count, b / count];
}

/**
 * Verifies on actual WebGL2:
 * 1. Atmosphere IBL cubemap orientation reflects +Y sky on the upper hemisphere and -Y ground on the lower hemisphere.
 * 2. Cubemap mip generation (`PHYS_GENERATE_MIPS`) populates mips 1..N via a disjoint scratch texture without a WebGL2
 *    feedback loop, so rougher metallic surfaces (sampling spec mip > 1) reflect the sky instead of sampling black.
 */
it('renders right-side-up Atmosphere IBL and non-black mipmapped metallic reflections on WebGL2', {
  timeout: 120_000,
}, async () => {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  document.body.append(canvas);

  const created = await createKernelCompatRenderer(canvas, {
    renderBackend: 'webgl2',
    renderPlugins: [standard3dBrowserPlugin()],
  });
  if (!created.ok) throw created.error;
  const init = await created.value.initialization;
  if (!init.ok) throw init.error;
  const { renderer, assets } = created.value;
  const runtimeErrors: unknown[] = [];
  const unsubscribe = renderer.subscribe((ev) => {
    if (ev.kind === 'error') runtimeErrors.push(ev.error);
  });

  try {
    expect(renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');

    const world = new World({ assets });
    const sphereMesh = assets.create(createSphereGeometry(1, 48, 32).unwrap()).unwrap();
    const smoothMat = assets
      .create(
        Materials.standard({
          baseColor: [0.85, 0.85, 0.85, 1],
          metallic: 1.0,
          roughness: 0.12,
        }),
      )
      .unwrap();
    const roughMat = assets
      .create(
        Materials.standard({
          baseColor: [0.85, 0.85, 0.85, 1],
          metallic: 1.0,
          roughness: 0.45,
        }),
      )
      .unwrap();

    const sphereEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        { component: MeshFilter, data: { assetHandle: sphereMesh } },
        { component: MeshRenderer, data: { materials: [smoothMat], lightingChannels: 1 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 3.2] } },
        {
          component: Camera,
          data: {
            aspect: 1,
            fov: Math.PI / 4,
            near: 0.1,
            far: 2000,
            antialias: 0,
            bloom: 0,
            exposure: 1,
            tonemap: TONEMAP_ACES_FILMIC,
          },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0.45, -0.65, -0.6],
          color: [1, 0.95, 0.87],
          intensity: 12,
          lightingChannels: 2,
          castShadow: false,
        },
      })
      .unwrap();
    world
      .spawn({
        component: Atmosphere,
        data: { mieScattering: 1.998e-6, mieAbsorption: 0.222e-6 },
      })
      .unwrap();
    const sky = world.spawn({ component: Skylight, data: { intensity: 1 } }).unwrap();

    const lease = renderer.attach(world).unwrap();
    const captureSphere = async () => {
      for (let i = 0; i < 6; i++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        await drawReadyFrame(renderer, { source: lease });
      }
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawReadyFrame(renderer, { source: lease }, ['final-display']);
      const observed = await renderer.observe(receipt, { include: ['final-display'] });
      if (!observed.ok) throw observed.error;
      const image = observed.value.observations?.find((v) => v.domain === 'final-display');
      if (!image) throw new Error('Missing completed WebGL2 final-display observation');
      const bpr = image.metadata.bytesPerRow;
      const isBgra = image.metadata.format.startsWith('bgra');
      return {
        top: sampleRgbaPatch(image.bytes, bpr, isBgra, 64, 38, 3),
        bot: sampleRgbaPatch(image.bytes, bpr, isBgra, 64, 90, 3),
      };
    };

    try {
      // 1. Smooth metallic sphere (samples near mip 0-1)
      const smooth = await captureSphere();
      expect(smooth.top[2], 'smooth metallic top sky blue').toBeGreaterThan(60);
      expect(smooth.top[2], 'smooth metallic top blue > red').toBeGreaterThan(smooth.top[0] * 1.25);
      expect(
        smooth.top[2],
        'smooth metallic top brighter than lower-hemisphere bounce',
      ).toBeGreaterThan(smooth.bot[2] * 1.1);
      expect(
        smooth.top[2] / Math.max(smooth.top[0], 1),
        'smooth metallic top bluer than lower-hemisphere bounce',
      ).toBeGreaterThan((smooth.bot[2] / Math.max(smooth.bot[0], 1)) * 1.15);

      // 2. Rougher metallic sphere (samples cubemap mip > 2; turns black if WebGL2 cubemap mipgen hits a feedback loop)
      world
        .set(sphereEntity, MeshRenderer, { materials: [roughMat], lightingChannels: 1 })
        .unwrap();
      const blackGround = await captureSphere();
      expect(blackGround.top[2]).toBeGreaterThan(50);
      expect(blackGround.top[2]).toBeGreaterThan(blackGround.top[0] * 1.15);
      expect(blackGround.top[2]).toBeGreaterThan(blackGround.bot[2] * 1.05);
      // A black lower hemisphere has no chromaticity. Its rough reflection
      // contains blue sky leaking across the horizon through the GGX filter.
      // Supply a neutral grey reference for the sky/ground colour-ratio test.
      const grey = AUTO_EXPOSURE_MIDDLE_GREY;
      world.set(sky, Skylight, { lowerHemisphereColor: [grey, grey, grey] }).unwrap();
      const rough = await captureSphere();
      expect(rough.bot[0]).toBeGreaterThan(blackGround.bot[0]);
      expect(rough.top[2], 'rough metallic top sky blue from mip > 1').toBeGreaterThan(50);
      expect(rough.top[2], 'rough metallic top blue > red').toBeGreaterThan(rough.top[0] * 1.15);
      expect(rough.top[2], 'rough metallic top brighter than bottom').toBeGreaterThan(
        rough.bot[2] * 1.05,
      );
      expect(
        rough.top[2] / Math.max(rough.top[0], 1),
        'rough metallic top bluer than bottom',
      ).toBeGreaterThan((rough.bot[2] / Math.max(rough.bot[0], 1)) * 1.08);

      expect(runtimeErrors).toEqual([]);
      const gl = canvas.getContext('webgl2');
      expect(gl?.getError()).toBe(0);
    } finally {
      lease.dispose();
    }
  } finally {
    unsubscribe();
    await renderer.dispose();
    canvas.remove();
  }
});
