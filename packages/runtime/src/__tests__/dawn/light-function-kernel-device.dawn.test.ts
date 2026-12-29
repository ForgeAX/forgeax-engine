import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  readLightFunctionAtlasStats,
  setLightFunctionAtlasSettings,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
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

/** Lights a white wall with one point light and returns the centre HDR pixel and Atlas stats. */
async function renderWall(
  lightFunction: boolean,
  options?: {
    readonly renderPath?: 'deferred' | 'forward';
    readonly slotResolution?: number;
    readonly supersample?: boolean;
    readonly deferredUsesAtlas?: boolean;
    readonly atlasCompatible?: boolean;
    readonly bodyExpr?: string;
    readonly id?: string;
  },
) {
  const id = options?.id ?? 'lf-red';
  const red = await cookTestLightFunction(
    id,
    `test_lf::${id.replaceAll('-', '_')}`,
    options?.bodyExpr ?? 'vec3<f32>(1.0, 0.08, 0.08)',
    options?.atlasCompatible === false ? { atlasCompatible: false } : undefined,
  );
  const created = await createKernelCompatRenderer(null, {
    renderPlugins: [standard3dBrowserPlugin()],
    width: SIZE,
    height: SIZE,
    bundler: { shaderManifestUrl: manifestUrl },
    ...(options?.renderPath ? { standardProfile: { renderPath: options.renderPath } } : {}),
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
    if (
      options?.slotResolution !== undefined ||
      options?.supersample !== undefined ||
      options?.deferredUsesAtlas !== undefined
    ) {
      setLightFunctionAtlasSettings(world, {
        ...(options.slotResolution !== undefined ? { slotResolution: options.slotResolution } : {}),
        ...(options.supersample !== undefined ? { supersample: options.supersample } : {}),
        ...(options.deferredUsesAtlas !== undefined
          ? { deferredUsesAtlas: options.deferredUsesAtlas }
          : {}),
      });
    }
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
    const stats = readLightFunctionAtlasStats(world);
    lease.dispose();
    expect(errors).toEqual([]);
    return { centre, stats };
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

it('supports UE 5.9 Path B high slotResolution (512) and 4x bake supersampling on real GPU', {
  timeout: 180_000,
}, async () => {
  const plain = await renderWall(false);
  const ss512 = await renderWall(true, {
    id: 'lf-red-ss512',
    slotResolution: 512,
    supersample: true,
  });

  const [plainR = 0, plainG = 0] = plain.centre;
  const [r = 0, g = 0, b = 0] = ss512.centre;
  expect(ss512.stats.slotResolution).toBe(512);
  expect(ss512.stats.supersample).toBe(true);
  expect(ss512.stats.uniqueSlots).toBe(1);
  expect(r / plainR).toBeGreaterThan(0.9);
  expect(g / plainG).toBeGreaterThan(0.04);
  expect(g / plainG).toBeLessThan(0.12);
  expect(b / plainG).toBeLessThan(0.12);
});

it('renders UE 5.9 Path A full-resolution screen-space Deferred Light Function (deferredUsesAtlas=false & atlasCompatible=false) without double-lighting', {
  timeout: 180_000,
}, async () => {
  const plain = await renderWall(false, { renderPath: 'deferred' });
  const pathA = await renderWall(true, {
    id: 'lf-red-path-a',
    renderPath: 'deferred',
    deferredUsesAtlas: false,
  });
  const incompat = await renderWall(true, {
    id: 'lf-red-incompat',
    renderPath: 'deferred',
    deferredUsesAtlas: true,
    atlasCompatible: false,
  });

  const [plainR = 0, plainG = 0] = plain.centre;
  expect(plainR).toBeGreaterThan(0.05);

  // Path A via deferredUsesAtlas=false: exact single-pass red modulation (no double lighting!).
  const [rA = 0, gA = 0, bA = 0] = pathA.centre;
  expect(pathA.stats.screenSpaceCount).toBe(1);
  expect(rA / plainR).toBeGreaterThan(0.9);
  expect(rA / plainR).toBeLessThan(1.1);
  expect(gA / plainG).toBeGreaterThan(0.04);
  expect(gA / plainG).toBeLessThan(0.12);
  expect(bA / plainG).toBeLessThan(0.12);

  // Path A via atlasCompatible=false: 0 Atlas slots allocated, 1 screen-space light, exact modulation.
  const [rI = 0, gI = 0, bI = 0] = incompat.centre;
  expect(incompat.stats.uniqueSlots).toBe(0);
  expect(incompat.stats.screenSpaceCount).toBe(1);
  expect(rI / plainR).toBeGreaterThan(0.9);
  expect(rI / plainR).toBeLessThan(1.1);
  expect(gI / plainG).toBeGreaterThan(0.04);
  expect(gI / plainG).toBeLessThan(0.12);
  expect(bI / plainG).toBeLessThan(0.12);
});
