import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { createRenderPublisher, renderPublicationTransfers } from '@forgeax/engine-runtime';
// `gpuOcclusion: true` on the Standard profile, through the public Renderer: the picture equals
// the direct path's and inspection reports what the GPU test left undrawn.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { renderFogFrames } from './translucent-fog.fixture';

type Box = readonly [x: number, y: number, z: number, sx: number, sy: number, sz: number];

// The camera looks down -Z from the origin. The wall hides the three boxes straight behind it.
const BOXES: readonly Box[] = [
  [0, 0, -8, 6, 5, 0.5],
  [0, 0, -13, 1, 1, 1],
  [-2, 0.5, -15, 1.5, 1, 1],
  [1.5, -1, -12, 0.5, 0.5, 0.5],
  [8, 0, -13, 1, 1, 1],
  [-8, 0, -13, 1, 1, 1],
];
const HIDDEN = 3;

/** 'lit': standard materials under a directional light. 'textured': the same, each sampling a
 *  checker texture. 'instanced': the small boxes are the instances of one entity; the wall stays
 *  an entity of its own. */
type Variant = 'unlit' | 'lit' | 'textured' | 'instanced';

/** An 8x8 two-tone checker, so a textured face has texels that differ from its neighbours. */
function checker(): Uint8Array {
  const data = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      const light = (x + y) % 2 === 0;
      data.set(light ? [240, 240, 240, 255] : [40, 60, 90, 255], (y * 8 + x) * 4);
    }
  return data;
}

function scene(registry?: AssetRegistry, variant: Variant = 'unlit'): World {
  const world = registry === undefined ? new World() : new World({ assets: registry });
  const assets = registry ?? testAssets(world);
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const texture =
    variant === 'textured'
      ? assets
          .create({
            kind: 'texture',
            shape: { viewDimension: '2d', extent: { width: 8, height: 8 } },
            format: 'rgba8unorm',
            colorSpace: 'srgb',
            mips: { kind: 'none' },
            data: checker(),
          } as never)
          .unwrap()
      : undefined;
  const shaded = variant === 'lit' || variant === 'textured';
  const material = (index: number) => {
    const shade = 0.2 + 0.12 * index;
    return assets
      .create(
        shaded
          ? Materials.standard({
              baseColor: [shade, 1 - shade, 0.5, 1],
              roughness: 0.6,
              metallic: 0,
              ...(texture === undefined ? {} : { baseColorTexture: { texture } }),
            } as never)
          : Materials.unlit([shade, 1 - shade, 0.5, 1]),
      )
      .unwrap();
  };
  if (shaded)
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [-0.3, -0.6, -0.7], color: [1, 1, 1], intensity: 2 },
      })
      .unwrap();
  const single = variant === 'instanced' ? BOXES.slice(0, 1) : BOXES;
  single.forEach(([x, y, z, sx, sy, sz], index) => {
    world
      .spawn(
        { component: Transform, data: { pos: [x, y, z], scale: [sx, sy, sz] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material(index)] } },
      )
      .unwrap();
  });
  if (variant === 'instanced') {
    const rest = BOXES.slice(1);
    const transforms = new Float32Array(rest.length * 16);
    rest.forEach(([x, y, z, sx, sy, sz], index) => {
      transforms.set([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, x, y, z, 1], index * 16);
    });
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material(1)] } },
        { component: Instances, data: { transforms } },
      )
      .unwrap();
  }
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 100 }),
      },
    )
    .unwrap();
  return world;
}

async function run(
  path: 'forward' | 'deferred',
  gpuOcclusion: boolean,
  variant: Variant = 'unlit',
) {
  const target = offscreenCanvas(128);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    standardProfile: { ...DEFAULT_STANDARD_PROFILE, gpuOcclusion },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  try {
    const world = scene(undefined, variant);
    await renderFogFrames(renderer, world, { path, frames: 4 });
    // Asking for the counts is what makes a following frame read them back.
    renderer.inspect();
    const image = await renderFogFrames(renderer, world, { path, frames: 4 });
    const counts = renderer.inspect().lodOcclusion;
    return {
      bytes: Array.from(image.bytes),
      culled: counts.culledCount,
      visible: counts.visibleCount,
    };
  } finally {
    renderer.dispose();
    target.destroy();
  }
}

for (const path of ['forward', 'deferred'] as const) {
  it(`gpuOcclusion draws the direct ${path} picture and reports the hidden objects`, {
    timeout: 180_000,
  }, async () => {
    const direct = await run(path, false);
    const culled = await run(path, true);
    expect(direct.culled).toBe(0);
    expect(culled.culled).toBe(HIDDEN);
    expect(culled.visible).toBe(direct.visible - HIDDEN);
    // The picture has the wall and the boxes beside it, and is the same either way.
    expect(new Set(direct.bytes).size).toBeGreaterThan(4);
    expect(culled.bytes).toEqual(direct.bytes);
  });
}

/** The same scene through the publication entry a render Worker receives. */
async function runPublished(gpuOcclusion: boolean) {
  const identity = { source: 'gpu-occlusion-profile', epoch: 1 };
  const target = offscreenCanvas(128);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    publicationSource: identity,
    bundler: {
      shaderManifestUrl: `data:application/json,${encodeURIComponent(JSON.stringify({ entries: [] }))}`,
    },
    standardProfile: {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath: 'forward',
      ambientOcclusion: { enabled: false },
      gpuOcclusion,
    },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const { renderer, assets, initialization } = built.value;
  (await initialization).unwrap();
  try {
    const world = scene(assets);
    const publisher = createRenderPublisher(
      world,
      assets,
      identity,
      renderer.inspect().capabilities,
    );
    let bytes: number[] = [];
    for (let index = 0; index < 8; index++) {
      const last = index === 7;
      world.update(1 / 60).unwrap();
      const publication = publisher.prepare(0).unwrap();
      const packet = structuredClone(publication.message);
      publication.accept();
      if (last) renderer.requestObservation(['linear-ldr']).unwrap();
      const receipt = renderer.draw({ publication: packet }).unwrap();
      (await receipt.completed).unwrap();
      publisher.recycle(packet.revision, renderPublicationTransfers(packet)).unwrap();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Asking for the counts is what makes a following frame read them back.
      renderer.inspect();
      if (!last) continue;
      const observed = (await renderer.observe(receipt, { include: ['linear-ldr'] })).unwrap();
      const image = observed.observations?.find((value) => value.domain === 'linear-ldr');
      if (image === undefined) throw new Error('no picture');
      bytes = Array.from(image.bytes);
    }
    const counts = renderer.inspect().lodOcclusion;
    return { bytes, culled: counts.culledCount, visible: counts.visibleCount };
  } finally {
    renderer.dispose();
    target.destroy();
  }
}

it('gpuOcclusion draws the direct picture from publications, as a render Worker receives them', {
  timeout: 180_000,
}, async () => {
  const direct = await runPublished(false);
  const culled = await runPublished(true);
  expect(direct.culled).toBe(0);
  expect(culled.culled).toBe(HIDDEN);
  expect(new Set(direct.bytes).size).toBeGreaterThan(4);
  expect(culled.bytes).toEqual(direct.bytes);
});

it('gpuOcclusion draws the direct deferred picture of lit standard materials', {
  timeout: 180_000,
}, async () => {
  const direct = await run('deferred', false, 'lit');
  const culled = await run('deferred', true, 'lit');
  expect(culled.culled).toBe(HIDDEN);
  // Shaded faces give many more levels than the flat colours of the unlit scene.
  expect(new Set(direct.bytes).size).toBeGreaterThan(12);
  expect(culled.bytes).toEqual(direct.bytes);
});

for (const path of ['forward', 'deferred'] as const) {
  it(`gpuOcclusion draws the direct ${path} picture of an instanced entity`, {
    timeout: 180_000,
  }, async () => {
    const direct = await run(path, false, 'instanced');
    const culled = await run(path, true, 'instanced');
    expect(new Set(direct.bytes).size).toBeGreaterThan(4);
    expect(culled.bytes).toEqual(direct.bytes);
    // What the test does with instances is reported, whatever it is.
    expect({ culled: culled.culled, visible: culled.visible }).toEqual({
      culled: HIDDEN,
      visible: direct.visible - HIDDEN,
    });
  });
}

for (const path of ['forward', 'deferred'] as const) {
  it(`gpuOcclusion draws the direct ${path} picture of lit, textured standard materials`, {
    timeout: 180_000,
  }, async () => {
    const direct = await run(path, false, 'textured');
    const untextured = await run(path, false, 'lit');
    const culled = await run(path, true, 'textured');
    expect(culled.culled).toBe(HIDDEN);
    expect(culled.visible).toBe(direct.visible - HIDDEN);
    // The texture is in the picture: it differs from the same scene without it.
    expect(direct.bytes).not.toEqual(untextured.bytes);
    expect(new Set(direct.bytes).size).toBeGreaterThan(12);
    expect(culled.bytes).toEqual(direct.bytes);
  });
}
