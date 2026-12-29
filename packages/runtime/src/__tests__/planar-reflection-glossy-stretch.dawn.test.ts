import { resolve } from 'node:path';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  perspective,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { type AssetHandle, createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { createServer, loadConfigFromFile } from 'vite';
import { expect, it } from 'vitest';
import { surfaceEvidenceGuid } from '../../../../apps/preview/src/surface-standard-evidence-identity';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { createDevImportTransport } from '../dev-import-transport';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { type LinearImage, readRgba, renderFogFrames } from './translucent-fog.fixture';

/**
 * A small red emitter hangs over a glossy metal floor seen at a grazing angle
 * (about 10 degrees), the wet floor under a hanging lamp. The floor reflects it
 * only through the camera's mipped PlanarReflection. A GGX lobe at grazing view
 * is about 1 / N.V times longer in the plane of incidence than across it, so a
 * glossy floor draws the emitter as a streak running toward the camera
 * (vertical on screen) whose length grows with roughness, while a mirror floor
 * keeps it compact. An isotropic mip blur keeps the reflection round.
 */
const SIZE = 128;
const FOV = (30 * Math.PI) / 180;
const EYE = [0, 1, 0] as const;
const LOOK = [0, -0.05, -12] as const;
const EMITTER = { position: [0, 1.2, -12] as const, size: 0.15 };

/** First image row below the horizon (the floor's far edge) plus a margin. */
function floorTopRow(): number {
  const pitch = Math.atan2(LOOK[1] - EYE[1], EYE[2] - LOOK[2]);
  const horizon = SIZE / 2 - ((SIZE / 2) * Math.tan(-pitch)) / Math.tan(FOV / 2);
  return Math.ceil(horizon) + 2;
}

/** Spawns the scene and returns the floor entity. */
function spawnScene(
  world: World,
  emitter: AssetHandle<'material'>,
  floor: AssetHandle<'material'>,
): EntityHandle {
  const assets = testAssets(world);
  world
    .spawn(
      { component: Transform, data: { pos: [...EMITTER.position] } },
      {
        component: MeshFilter,
        data: {
          assetHandle: assets
            .create(createBoxGeometry(EMITTER.size, EMITTER.size, EMITTER.size).unwrap())
            .unwrap(),
        },
      },
      { component: MeshRenderer, data: { materials: [emitter] } },
    )
    .unwrap();
  const floorEntity = world
    .spawn(
      {
        component: Transform,
        data: { quat: quat.fromEuler(quat.create(), -Math.PI / 2, 0, 0, 'XYZ') },
      },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createPlaneGeometry(80, 80).unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [floor] } },
    )
    .unwrap();
  const camera = world
    .spawn(
      {
        component: Transform,
        data: { pos: [...EYE], quat: quat.fromLookAt(quat.create(), EYE, LOOK, [0, 1, 0]) },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: FOV, aspect: 1, near: 0.1, far: 100 }),
          antialias: 0,
          bloom: 0,
          tonemap: 0,
          clearColor: [0, 0, 0, 1],
        } as never,
      },
    )
    .unwrap();
  world
    .addComponent(camera, {
      component: PlanarReflection,
      data: { resolutionScale: 1, generateMipmaps: true },
    })
    .unwrap();
  return floorEntity;
}

interface Reflection {
  readonly peak: number;
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
}

/** Bounding box of the floor's connected region above a fifth of its peak red. */
function measureReflection(image: LinearImage): Reflection {
  const top = floorTopRow();
  const red = new Float32Array(SIZE * SIZE);
  let peakIndex = top * SIZE;
  for (let y = top; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const value = readRgba(image, x, y)[0];
      red[y * SIZE + x] = value;
      if (value > (red[peakIndex] ?? 0)) peakIndex = y * SIZE + x;
    }
  const peak = red[peakIndex] ?? 0;
  const threshold = peak * 0.2;
  const seen = new Uint8Array(SIZE * SIZE);
  const stack = [peakIndex];
  seen[peakIndex] = 1;
  let [minX, maxX, minY, maxY] = [SIZE, -1, SIZE, -1];
  while (stack.length > 0) {
    const index = stack.pop() as number;
    const x = index % SIZE;
    const y = Math.floor(index / SIZE);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < top || nx >= SIZE || ny >= SIZE) continue;
      const next = ny * SIZE + nx;
      if (seen[next] === 1 || (red[next] ?? 0) < threshold) continue;
      seen[next] = 1;
      stack.push(next);
    }
  }
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  return { peak, width, height, aspect: height / width };
}

it.each([
  'forward',
  'deferred',
] as const)('stretches a glossy planar reflection along the GGX lobe toward the camera (%s)', {
  timeout: 240_000,
}, async (path) => {
  // Planar receivers are cooked Standard specializations (apps/preview evidence pack).
  process.env.FORGEAX_SURFACE_ONLY = '1';
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'test' },
    resolve('apps/preview/vite.config.ts'),
  );
  if (loaded === null) throw new Error('Preview configuration missing');
  const server = await createServer({
    ...loaded.config,
    configFile: false,
    root: resolve('apps/preview'),
    logLevel: 'error',
    server: { ...loaded.config.server, host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  const baseUrl = server.resolvedUrls?.local[0];
  if (baseUrl === undefined) throw new Error('Preview URL unavailable');
  const binding = createStandaloneRuntimeAssetBinding('preview');
  const liveBinding = {
    ...binding,
    catalogUrl: new URL(binding.catalogUrl, baseUrl).href,
    importUrlBase: new URL(binding.importUrlBase, baseUrl).href,
    packageUrlBase: new URL(binding.packageUrlBase, baseUrl).href,
  };
  const target = offscreenCanvas(SIZE);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    bundler: {
      shaderManifestUrl: new URL('shaders/manifest.json', baseUrl).href,
      importTransport: createDevImportTransport(liveBinding),
    },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const host = built.value;
  host.assets.configureRuntimeBinding(liveBinding);
  try {
    const load = async (name: string) =>
      (
        await host.assets.load(
          host.assets.parseGuid(surfaceEvidenceGuid(`material/${name}`)),
          'material',
        )
      ).unwrap();
    const [red, ...floors] = await Promise.all(
      ['planar-red', 'planar-glossy-0', 'planar-glossy-15', 'planar-glossy-25'].map(load),
    );
    // One World per asset owner: the floor swaps its material between renders.
    const world = new World({ assets: host.assets });
    const floor = spawnScene(
      world,
      red as AssetHandle<'material'>,
      floors[0] as AssetHandle<'material'>,
    );
    const measure = async (index: number) => {
      world
        .set(floor, MeshRenderer, { materials: [floors[index] as AssetHandle<'material'>] })
        .unwrap();
      return measureReflection(
        await renderFogFrames(host.renderer, world, { path, frames: 8, domain: 'linear-hdr' }),
      );
    };
    const mirror = await measure(0);
    const glossy = await measure(1);
    const rough = await measure(2);
    const summary = JSON.stringify({ path, mirror, glossy, rough });
    for (const reflection of [mirror, glossy, rough])
      expect(reflection.peak, summary).toBeGreaterThan(0.002);
    // The mirror keeps the emitter's own compact image (about 3 px).
    expect(mirror.height, summary).toBeLessThanOrEqual(6);
    expect(mirror.aspect, summary).toBeLessThan(2);
    // Glossy floors draw a streak toward the camera, far taller than wide
    // (falsifier: an isotropic mip blur keeps the aspect near one) ...
    expect(glossy.aspect, summary).toBeGreaterThan(2.5);
    expect(rough.aspect, summary).toBeGreaterThan(2.5);
    // ... whose length grows with roughness.
    expect(glossy.height, summary).toBeGreaterThan(mirror.height * 2);
    expect(rough.height, summary).toBeGreaterThan(glossy.height * 1.5);
  } finally {
    await host.renderer.dispose();
    target.destroy();
    await server.close();
  }
});
