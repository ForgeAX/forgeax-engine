import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
  SpotLight,
} from '@forgeax/engine-render';
import * as webgpu from '@forgeax/engine-rhi-webgpu';
import { Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { constructRuntimeRendererHost } from '../renderer-host';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import { type LinearImage, readRgba, renderFogFrames } from './translucent-fog.fixture';

/**
 * A hanging lamp over a glossy metal floor seen at a grazing angle (the wet
 * industrial floor of the concept art). A point source only gives a compact
 * highlight; a lamp with `sourceLength` (a tube along its axis) and a small
 * `sourceRadius` reflects as a streak running from under the lamp toward the
 * camera, by the representative-point specular. The floor is metallic, so
 * every lit pixel is specular.
 */
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const SIZE = 96;
const EYE = [0, 1.6, 0] as const;
const LOOK = [0, 0.2, -8] as const;
const LAMP = [0, 3.5, -14] as const;
const TUBE = { sourceRadius: 0.03, sourceLength: 1.2 } as const;

type Kind = 'point' | 'spot';

function spawnScene(world: World, kind: Kind, source: boolean): void {
  const assets = testAssets(world);
  const floor = Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 1, roughness: 0.12 });
  world
    .spawn(
      {
        component: Transform,
        data: { quat: quat.fromEuler(quat.create(), -Math.PI / 2, 0, 0, 'XYZ') },
      },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createPlaneGeometry(80, 80).unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [assets.create(floor).unwrap()] } },
    )
    .unwrap();
  const extent = source ? TUBE : { sourceRadius: 0, sourceLength: 0 };
  world
    .spawn(
      { component: Transform, data: { pos: [...LAMP] } },
      kind === 'point'
        ? { component: PointLight, data: { intensity: 4000, ...extent } }
        : {
            component: SpotLight,
            data: {
              direction: [0, -1, 0],
              intensity: 4000,
              innerConeDeg: 80,
              outerConeDeg: 85,
              ...extent,
            },
          },
    )
    .unwrap();
  world
    .spawn(
      {
        component: Transform,
        data: { pos: [...EYE], quat: quat.fromLookAt(quat.create(), EYE, LOOK, [0, 1, 0]) },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: (40 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
          antialias: 0,
          bloom: 0,
          tonemap: 0,
          clearColor: [0, 0, 0, 1],
        } as never,
      },
    )
    .unwrap();
}

interface Highlight {
  readonly peak: number;
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  readonly bottom: number;
}

/** Bounding box of the connected region above a fifth of the peak luminance. */
function measureHighlight(image: LinearImage): Highlight {
  const luma = new Float32Array(SIZE * SIZE);
  let peakIndex = 0;
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const [r, g, b] = readRgba(image, x, y);
      const value = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      luma[y * SIZE + x] = value;
      if (value > (luma[peakIndex] ?? 0)) peakIndex = y * SIZE + x;
    }
  const peak = luma[peakIndex] ?? 0;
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
      if (nx < 0 || ny < 0 || nx >= SIZE || ny >= SIZE) continue;
      const next = ny * SIZE + nx;
      if (seen[next] === 1 || (luma[next] ?? 0) < threshold) continue;
      seen[next] = 1;
      stack.push(next);
    }
  }
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  return { peak, width, height, aspect: height / width, bottom: maxY };
}

it.each([
  ['forward', 'point'],
  ['forward', 'spot'],
  ['deferred', 'point'],
  ['deferred', 'spot'],
] as const)(
  'stretches a %s %s lamp with a source extent into a floor streak',
  {
    timeout: 180_000,
  },
  async (path, kind) => {
    const target = offscreenCanvas(SIZE);
    const built = await constructRuntimeRendererHost(
      target.canvas,
      { rhi: webgpu.rhi },
      { shaderManifestUrl: manifestUrl },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.error));
    const host = built.value;
    try {
      const measure = async (source: boolean) => {
        const world = new World();
        spawnScene(world, kind, source);
        return measureHighlight(
          await renderFogFrames(host.renderer, world, { path, frames: 4, domain: 'linear-hdr' }),
        );
      };
      const point = await measure(false);
      const tube = await measure(true);
      const summary = JSON.stringify({ path, kind, point, tube });
      expect(point.peak, summary).toBeGreaterThan(0.5);
      expect(tube.peak, summary).toBeGreaterThan(0.5);
      // The point source keeps a short highlight, only the GGX lobe's own
      // grazing stretch (the falsifier: without source extents the tube lamp
      // renders exactly like this).
      expect(point.aspect, summary).toBeLessThan(5);
      // The tube reflects as a streak toward the camera, far taller than wide
      // and more than twice as long as the point highlight.
      expect(tube.aspect, summary).toBeGreaterThan(6);
      expect(tube.height, summary).toBeGreaterThan(point.height * 2);
      // It runs down the screen from under the lamp, toward the camera.
      expect(tube.bottom, summary).toBeGreaterThan(point.bottom);
    } finally {
      host.renderer.dispose();
      target.destroy();
    }
  },
);
