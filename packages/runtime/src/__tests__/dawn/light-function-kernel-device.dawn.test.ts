import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import {
  cookTestLightFunction,
  registerCookedLfMaterial,
} from '../../../../render/src/pipeline/__tests__/light-function-cook.fixture';
import { createKernelCompatRenderer } from '../../createKernelCompatRenderer';
import { testAssets } from '../helpers/runtime-assets';
import { readPixel } from '../oit.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const SIZE = 96;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

/** Lights a white wall with one point light and returns the centre HDR pixel. */
async function renderWall(lightFunction: boolean) {
  const red = await cookTestLightFunction('lf-red', 'test_lf::red', 'vec3<f32>(1.0, 0.08, 0.08)');
  const created = await createKernelCompatRenderer(null, {
    width: SIZE,
    height: SIZE,
    bundler: { shaderManifestUrl: manifestUrl },
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  try {
    const errors: unknown[] = [];
    host.renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const world = new World();
    const assets = testAssets(world);
    const wall = assets.create(createPlaneGeometry(10, 10).unwrap()).unwrap();
    const white = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1 }))
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: wall } },
        { component: MeshRenderer, data: { materials: [white] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: {
            projection: 1,
            left: -2,
            right: 2,
            bottom: -2,
            top: 2,
            near: 0.1,
            far: 20,
            aspect: 1,
            antialias: 0,
            bloom: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
      )
      .unwrap();
    const light = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 1.5] } },
        { component: PointLight, data: { color: [1, 1, 1], intensity: 12, range: 10, decay: 2 } },
      )
      .unwrap();
    if (lightFunction) {
      const material = registerCookedLfMaterial(world, red, host.assets.shaderRegistry);
      world
        .addComponent(light, {
          component: LightFunction,
          data: { material, scale: [1, 1, 1], fadeDistance: 100 },
        })
        .unwrap();
    }
    const lease = host.renderer.attach(world).unwrap();
    let centre: readonly number[] = [];
    // The light function's time input advances every frame, so every frame bakes.
    for (let frame = 0; frame < 4; frame++) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawReadyFrame(host.renderer, { source: lease }, ['linear-hdr']);
      const observed = (await host.renderer.observe(receipt, { include: ['linear-hdr'] })).unwrap();
      const hdr = observed.observations?.find((entry) => entry.domain === 'linear-hdr');
      if (hdr === undefined) throw new Error('Missing linear-hdr observation');
      centre = readPixel(hdr.bytes, hdr.metadata, SIZE >> 1, SIZE >> 1);
    }
    lease.dispose();
    expect(errors).toEqual([]);
    return { centre };
  } finally {
    (await host.renderer.dispose()).unwrap();
  }
}

it('modulates a point light through a baked light function on a kernel-owned device', {
  timeout: 180_000,
}, async () => {
  const plain = await renderWall(false);
  const owned = await renderWall(true);

  const [plainR = 0, plainG = 0] = plain.centre;
  const [r = 0, g = 0, b = 0] = owned.centre;
  expect(plainR).toBeGreaterThan(0.05);
  expect(plainG / plainR).toBeGreaterThan(0.9);
  // The function keeps red and passes 8% of green and blue.
  expect(r / plainR).toBeGreaterThan(0.9);
  expect(g / plainG).toBeGreaterThan(0.04);
  expect(g / plainG).toBeLessThan(0.12);
  expect(b / plainG).toBeLessThan(0.12);
});
