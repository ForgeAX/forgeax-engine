import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Cloud shadow with several views in one frame, through the public Renderer: two cameras a
// hundred kilometres apart, each above its own sunlit floor under one overcast layer, drawn
// side by side. The Beer map covers forty kilometres, so a map placed for one camera holds
// nothing for the other.

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  CameraView,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { constantVolume } from './helpers/volume-material';

const SIZE = 128;
const SITES = [0, 100_000] as const;

async function scene() {
  const { assets, material: volume } = await constantVolume(0.0025);
  const world = new World({ assets });
  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.3, -0.75, -0.5],
        color: [1, 1, 1],
        intensity: 2,
        castCloudShadows: true,
        cloudShadowExtentMeters: 40000,
        cloudShadowOnSurfaceStrength: 1,
      },
    })
    .unwrap();
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const material = assets
    .create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 1, metallic: 0 }))
    .unwrap();
  SITES.forEach((x, index) => {
    world
      .spawn(
        { component: Transform, data: { pos: [x, -0.5, 0], scale: [400, 1, 400] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    const eye: [number, number, number] = [x, 6, 6];
    world
      .spawn(
        {
          component: Transform,
          data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [x, 0, 0], [0, 1, 0]) },
        },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 4, aspect: 0.5, near: 0.1, far: 1000 }),
        },
        { component: CameraView, data: { viewport: [index * 0.5, 0, 0.5, 1], order: index } },
      )
      .unwrap();
  });
  world
    .spawn(
      {
        component: VolumetricCloudLayer,
        data: { material: volume, bottomMeters: 800, thicknessMeters: 2500 },
      },
      { component: VolumetricCloudRendering, data: { shadowSpatialFiltering: 2 } },
    )
    .unwrap();
  return { world, sun, assets };
}

/** Mean 8-bit brightness of the left and right halves of an 8-bit four-channel picture. */
function halves(image: {
  readonly bytes: Uint8Array;
  readonly bytesPerRow: number;
}): [number, number] {
  const sums: [number, number] = [0, 0];
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const i = y * image.bytesPerRow + x * 4;
      sums[x < SIZE / 2 ? 0 : 1] +=
        ((image.bytes[i] ?? 0) + (image.bytes[i + 1] ?? 0) + (image.bytes[i + 2] ?? 0)) / 3;
    }
  const count = (SIZE * SIZE) / 2;
  return [sums[0] / count, sums[1] / count];
}

it('shades the floor of each camera view by the cloud above that view', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(SIZE);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
    standardProfile: { ...DEFAULT_STANDARD_PROFILE },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  const { world, sun, assets } = await scene();
  try {
    const lease = renderer.attach(world);
    if (!lease.ok) throw lease.error;
    const picture = async (castCloudShadows: boolean) => {
      world
        .set(sun, DirectionalLight, {
          castCloudShadows,
        })
        .unwrap();
      for (let index = 0; index < 6; index++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const last = index === 5;
        const frame = await drawReadyFrame(
          renderer,
          { source: lease.value },
          last ? ['final-display'] : undefined,
        );
        if (!last) continue;
        const observed = await renderer.observe(frame, { include: ['final-display'] });
        if (!observed.ok) throw observed.error;
        const image = observed.value.observations?.find((o) => o.domain === 'final-display');
        if (image === undefined) throw new Error('no final-display picture');
        expect(image.metadata.format).toMatch(/^(rgba|bgra)8unorm/);
        return halves({ bytes: image.bytes, bytesPerRow: image.metadata.bytesPerRow });
      }
      throw new Error('unreachable');
    };
    const cast = await picture(true);
    const uncast = await picture(false);
    const values = JSON.stringify({ cast, uncast });
    // Both views show a lit floor, and the same one.
    expect(Math.min(...uncast), values).toBeGreaterThan(40);
    expect(Math.abs(uncast[0] - uncast[1]), values).toBeLessThan(2);
    // Each is darkened under the overcast layer, the far one as much as the near one.
    expect(cast[0], values).toBeLessThan(uncast[0] * 0.5);
    expect(cast[1], values).toBeLessThan(uncast[1] * 0.5);
    expect(Math.abs(cast[0] - cast[1]), values).toBeLessThan(2);
  } finally {
    renderer.dispose();
    assets.dispose();
    target.destroy();
  }
});
