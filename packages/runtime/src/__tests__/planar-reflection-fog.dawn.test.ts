import { resolve } from 'node:path';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  Fog,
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
 * A red unlit box floats over a mirror floor under exponential height fog.
 * The floor shows the box through the camera's PlanarReflection. Light from
 * the box reaches the eye along the real reflected path: box to mirror, then
 * mirror to eye, both above the floor where the fog is thin. The capture is
 * rendered from the mirrored eye under the floor, where the fog is several
 * times denser; it must still fog only the box-to-mirror segment, because the
 * display view fogs the mirror itself. Red is fogged only by transmittance
 * (blue fog), so the red channel over the fog-free red is the product of the
 * two segments' transmittance.
 */
const SIZE = 64;
const FOV = Math.PI / 3;
const EYE = [0, 2, 6] as const;
const LOOK = [0, 0.5, -2] as const;
const BOX = { x: 1.5, yMin: 1, yMax: 2, front: -1.5 } as const;
const FOG = { density: 0.08, heightFalloff: 0.8 } as const;

type V3 = readonly [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3, s = 1): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize = (a: V3): V3 => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** The engine's analytic height-fog transmittance along one segment (fog.wgsl). */
function transmittance(from: V3, to: V3): number {
  const delta = sub(to, from);
  const distance = Math.hypot(...delta);
  const rho = FOG.density * Math.exp(-FOG.heightFalloff * from[1]);
  const t = FOG.heightFalloff * delta[1];
  const integral = Math.abs(t) < 0.001 ? 1 - t / 2 + (t * t) / 6 : (1 - Math.exp(-t)) / t;
  return Math.exp(-rho * distance * integral);
}

interface MirrorSample {
  readonly x: number;
  readonly y: number;
  /** Eye to mirror, then mirror to box: the real path. */
  readonly real: number;
  /** Eye to mirror, then the mirrored eye to the box: the capture's own path. */
  readonly mirrored: number;
}

/** Display pixels that see the box's front face in the mirror, away from its edges. */
function mirrorSamples(): MirrorSample[] {
  const forward = normalize(sub(LOOK, EYE));
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  const tanHalf = Math.tan(FOV / 2);
  const samples: MirrorSample[] = [];
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const nx = (((x + 0.5) / SIZE) * 2 - 1) * tanHalf;
      const ny = (1 - ((y + 0.5) / SIZE) * 2) * tanHalf;
      const ray = normalize(add(add(forward, right, nx), up, ny));
      if (ray[1] >= 0) continue;
      const hit = add(EYE, ray, -EYE[1] / ray[1]);
      const reflected: V3 = [ray[0], -ray[1], ray[2]];
      if (reflected[2] >= 0) continue;
      const box = add(hit, reflected, (BOX.front - hit[2]) / reflected[2]);
      const margin = 0.15;
      if (Math.abs(box[0]) > BOX.x / 2 - margin) continue;
      if (box[1] < BOX.yMin + margin || box[1] > BOX.yMax - margin) continue;
      const toMirror = transmittance(EYE, hit);
      const mirroredEye: V3 = [EYE[0], -EYE[1], EYE[2]];
      samples.push({
        x,
        y,
        real: toMirror * transmittance(hit, box),
        mirrored: toMirror * transmittance(mirroredEye, box),
      });
    }
  return samples;
}

interface SceneMaterials {
  readonly red: AssetHandle<'material'>;
  readonly mirror: AssetHandle<'material'>;
}

function spawnScene(world: World, materials: SceneMaterials): void {
  const assets = testAssets(world);
  world
    .spawn(
      { component: Transform, data: { pos: [0, (BOX.yMin + BOX.yMax) / 2, BOX.front - 0.5] } },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createBoxGeometry(BOX.x, 1, 1).unwrap()).unwrap() },
      },
      {
        component: MeshRenderer,
        data: { materials: [materials.red] },
      },
    )
    .unwrap();
  world
    .spawn(
      {
        component: Transform,
        data: { quat: quat.fromEuler(quat.create(), -Math.PI / 2, 0, 0, 'XYZ') },
      },
      {
        component: MeshFilter,
        // Subdivided so a per-vertex fog route samples the floor densely.
        data: {
          assetHandle: assets.create(createPlaneGeometry(40, 40, 64, 64).unwrap()).unwrap(),
        },
      },
      { component: MeshRenderer, data: { materials: [materials.mirror] } },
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
          ...perspective({ fov: FOV, aspect: 1, near: 0.1, far: 60 }),
          antialias: 0,
          bloom: 0,
          tonemap: 0,
          clearColor: [0, 0, 0, 1],
        } as never,
      },
    )
    .unwrap();
  world
    .addComponent(camera, { component: PlanarReflection, data: { resolutionScale: 1 } })
    .unwrap();
}

it.each([
  'forward',
  'deferred',
] as const)('fogs a planar reflection along the real reflected path (%s)', {
  timeout: 180_000,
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
    const [red, mirror] = await Promise.all([load('planar-red'), load('planar-mirror')]);
    // One World per asset owner: the same scene renders clear, then fogged.
    const world = new World({ assets: host.assets });
    spawnScene(world, { red, mirror });
    const render = (): Promise<LinearImage> =>
      renderFogFrames(host.renderer, world, { path, frames: 8 });
    const clear = await render();
    world.spawn({ component: Fog, data: { color: [0, 0, 1], ...FOG, maxOpacity: 1 } }).unwrap();
    const fogged = await render();
    const samples = mirrorSamples();
    expect(samples.length).toBeGreaterThan(20);
    let realError = 0;
    let mirroredError = 0;
    const rows: string[] = [];
    for (const sample of samples) {
      const reflectance = readRgba(clear, sample.x, sample.y)[0];
      expect(reflectance, `mirror reflects the box at ${sample.x},${sample.y}`).toBeGreaterThan(
        0.5,
      );
      const ratio = readRgba(fogged, sample.x, sample.y)[0] / reflectance;
      realError += Math.abs(ratio - sample.real);
      mirroredError += Math.abs(ratio - sample.mirrored);
      if (rows.length < 6)
        rows.push(
          `${sample.x},${sample.y}: ${ratio.toFixed(3)} real ${sample.real.toFixed(3)} mirrored ${sample.mirrored.toFixed(3)}`,
        );
    }
    realError /= samples.length;
    mirroredError /= samples.length;
    const summary = JSON.stringify({ realError, mirroredError, rows });
    expect(realError, summary).toBeLessThan(0.03);
    // Falsifier: fogging the mirrored eye's path is far darker.
    expect(mirroredError, summary).toBeGreaterThan(0.15);
  } finally {
    await host.renderer.dispose();
    target.destroy();
    await server.close();
  }
});
