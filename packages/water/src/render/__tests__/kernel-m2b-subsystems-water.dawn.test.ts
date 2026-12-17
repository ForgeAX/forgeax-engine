// Water on KernelRenderHost, on a real device: WaterAdvanced underwater optics, two bodies at
// their own levels, and the Single Layer Water surface with bathymetry and cooked waves.

import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { type MaterialAsset, ok, type WaterBodyAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel as createDawnKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { cookWaterAsset } from '../../index';
import { createWaterKernelHost } from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function makeOceanAsset(baseHeightM = 0): WaterBodyAsset {
  const mkPt = (inputKey: number, x: number, z: number) => ({
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [mkPt(0, -32, -32), mkPt(1, 32, -32), mkPt(2, 32, 32), mkPt(3, -32, 32)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM,
    overlapPriority: 0,
    maxWaveHeightM: 0.25,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-32, -32],
      [32, -32],
      [32, 32],
      [-32, 32],
    ],
    oceanExtentM: [64, 64],
    oceanCenterM: [0, 0],
  };
}

function meanRgb(pixels: Uint8Array): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const n = pixels.length >>> 2;
  for (let i = 0; i < pixels.length; i += 4) {
    r += pixels[i] ?? 0;
    g += pixels[i + 1] ?? 0;
    b += pixels[i + 2] ?? 0;
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

describe('KernelRenderHost Wave M2B-3 Water [dawn-metal-gpu]', () => {
  it('renders WaterAdvanced underwater Beer-Lambert optics and caustics on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
        .unwrap();
      const oceanHandle = assets.create(makeOceanAsset(0)).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.85, -0.4]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 2.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.7, 0.8, 0.95]), intensity: 0.9 },
        })
        .unwrap();
      // Seabed slab at y = -3.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, -3.2, 0]),
              scale: new Float32Array([30, 0.4, 30]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [sandMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, -1.6, 5];
      const target: [number, number, number] = [0, -2.5, 0];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.6, 0.5, 0.4, 1]),
            },
          },
        )
        .unwrap();

      // Dry baseline without water body.
      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.5, readbackTicketId: 4301 })
        .unwrap();
      const dryImg = (await host.readbackTicket(4301)).unwrap();
      const [dryR, , dryB] = meanRgb(dryImg.pixels);

      // Spawn WaterBodyInstance at y = 0 -> camera at y = -1.6 is underwater.
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: oceanHandle } },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 1.0, readbackTicketId: 4302 })
        .unwrap();
      const wetImg = (await host.readbackTicket(4302)).unwrap();
      const [wetR, , wetB] = meanRgb(wetImg.pixels);

      expect(host.getSubsystemsStatus().waterAdvancedActive).toBe(true);
      // Underwater red absorption makes B/R ratio dramatically higher than warm dry sand baseline.
      expect(wetB / Math.max(wetR, 1)).toBeGreaterThan((dryB / Math.max(dryR, 1)) * 1.4);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('resolves an ocean and a raised lake in one scene, each at its own level', async () => {
    const kernel = await createDawnKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
        .unwrap();
      const ocean = assets.create(makeOceanAsset(0)).unwrap();
      // A 20 m lake whose surface is 10 m above the sea, 100 m east of the ocean's centre.
      const lake = assets
        .create({
          ...makeOceanAsset(10),
          type: 'lake',
          oceanExtentM: undefined,
          oceanCenterM: undefined,
          queryFootprint: [
            [-10, -10],
            [10, -10],
            [10, 10],
            [-10, 10],
          ],
        } as WaterBodyAsset)
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.85, -0.4]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 2.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.7, 0.8, 0.95]), intensity: 0.9 },
        })
        .unwrap();
      for (const [x, y] of [
        [0, -3.2],
        [100, 6.8],
      ] as const) {
        world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array([x, y, 0]), scale: new Float32Array([30, 0.4, 30]) },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            { component: MeshRenderer, data: { materials: [sandMat] } },
          )
          .unwrap();
      }
      let camera: EntityHandle | undefined;
      let ticket = 4350;
      // Each view looks slightly down the -Z axis from the given eye.
      const blueOverRed = async (eye: [number, number, number]) => {
        const target: [number, number, number] = [eye[0], eye[1] - 0.9, eye[2] - 5];
        // One camera entity per view, so no view inherits another's pose.
        if (camera !== undefined) world.despawn(camera).unwrap();
        camera = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
                clearColor: new Float32Array([0.6, 0.5, 0.4, 1]),
              },
            },
          )
          .unwrap();
        ticket++;
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            elapsedSeconds: 1,
            readbackTicketId: ticket,
          })
          .unwrap();
        const [r, , b] = meanRgb((await host.readbackTicket(ticket)).unwrap().pixels);
        return b / Math.max(r, 1);
      };
      const seaEye: [number, number, number] = [0, -1.6, 5];
      const lakeEye: [number, number, number] = [100, 8.4, 5];
      const drySea = await blueOverRed(seaEye);
      const dryLake = await blueOverRed(lakeEye);

      for (const [body, x] of [
        [ocean, 0],
        [lake, 100],
      ] as const) {
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([x, 0, 0]) } },
            { component: WaterBodyInstance, data: { body } },
          )
          .unwrap();
      }
      const wetSea = await blueOverRed(seaEye);
      const status = host.getSubsystemsStatus();
      expect(status.waterBodies).toBe(2);
      expect(status.waterBodiesDropped).toBe(0);
      // Overlap order puts the higher surface first.
      expect(status.waterLevel).toBeCloseTo(10, 4);
      expect(wetSea).toBeGreaterThan(drySea * 1.4);
      // 8.4 m is above the sea and below the lake surface: only the lake can submerge this eye.
      expect(await blueOverRed(lakeEye)).toBeGreaterThan(dryLake * 1.4);
      // The same height over the ocean is above its surface, outside the lake.
      const aboveSea = await blueOverRed([0, 8.4, 5]);
      expect(aboveSea).toBeLessThan(wetSea);
      // Between the bodies there is no water at any height.
      expect(await blueOverRed([60, -1.6, 5])).toBeLessThan(drySea * 1.2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders EcsWaterSync Single-Layer Water Beer-Lambert bathymetry and cooked Gerstner WaveSet on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const guidMap = new Map<string, unknown>();
    Object.defineProperty(assets, 'findByGuid', {
      value: (guid: string) => guidMap.get(guid),
      configurable: true,
    });
    const world = new World({ assets });

    try {
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.95, 0.82, 0.55, 1], roughness: 0.9 }))
        .unwrap();
      const cols = 16;
      const rows = 16;
      const heights = new Float32Array(cols * rows);
      const weights = new Float32Array(cols * rows).fill(1);
      for (let z = 0; z < rows; z++) {
        for (let x = 0; x < cols; x++) {
          const u = x / (cols - 1);
          // Left half shallow (-0.35 m), right half deep (-10 m)
          heights[z * cols + x] = u < 0.5 ? -0.35 : -10.0;
        }
      }
      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns: cols,
          rows,
          spacing: 1.6,
          subsectionVertices: cols,
          heights,
          weights,
          layers: [{ material: Number(sandMat) as never, blend: 'weight' as const }],
        } as never)
        .unwrap();

      const slwGuid = '01900000-0000-7000-8000-00000000b101';
      const waveGuid = '01900000-0000-7000-8000-00000000b102';
      const slwMatHandle = assets
        .create({
          kind: 'material',
          passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
          parameters: [
            { name: 'absorptionPerM', type: 'vec3' },
            { name: 'scatteringPerM', type: 'vec3' },
            { name: 'roughness', type: 'f32' },
            { name: 'foamAmount', type: 'f32' },
            { name: 'surfaceCrestFoamAmount', type: 'f32' },
          ],
          values: {
            absorptionPerM: [0.95, 0.14, 0.03],
            scatteringPerM: [0.02, 0.06, 0.09],
            roughness: 0.04,
            foamAmount: 0.3,
            surfaceCrestFoamAmount: 0.4,
          },
        } as unknown as MaterialAsset)
        .unwrap();
      const cookedWaveSet = cookWaterAsset(
        {
          kind: 'water-wave-set',
          waveSource: {
            kind: 'generated',
            seed: 42,
            generatorId: 'custom-gerstner-test',
            generatorVersion: '1',
            generatorConfig: {},
          },
          depthMaskM: 2.0,
          maxWaveHeightM: 0.5,
          timeSource: 'fixed-step',
        },
        {
          generateWaves: () =>
            ok([
              { directionXZ: [1, 0], wavelengthM: 6, amplitudeM: 0.14, steepness: 0.25 },
              {
                directionXZ: [0.7, 0.71414284],
                wavelengthM: 3.5,
                amplitudeM: 0.08,
                steepness: 0.2,
              },
            ]),
        },
      ).unwrap();
      const waveHandle = assets.create(cookedWaveSet).unwrap();
      guidMap.set(slwGuid, slwMatHandle);
      guidMap.set(waveGuid, waveHandle);

      const oceanAsset: WaterBodyAsset = {
        ...makeOceanAsset(0),
        surfaceMaterialGuid: slwGuid,
        waveSetGuid: waveGuid,
        oceanExtentM: [24, 24],
      };
      const oceanHandle = assets.create(oceanAsset).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.1, -0.95, -0.2]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.55, 0.72, 0.95]), intensity: 0.7 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-11.5, 0, -11.5]) } },
          { component: Terrain, data: { asset: terrainHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: oceanHandle } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 9.5, 0.2];
      const target: [number, number, number] = [0, 0, 0];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 120 }),
              clearColor: new Float32Array([0.2, 0.3, 0.45, 1]),
            },
          },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.2, readbackTicketId: 4701 })
        .unwrap();
      const f0 = (await host.readbackTicket(4701)).unwrap();
      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 1.9, readbackTicketId: 4702 })
        .unwrap();
      const f1 = (await host.readbackTicket(4702)).unwrap();

      let shallowR = 0;
      let shallowB = 0;
      let deepR = 0;
      let deepB = 0;
      for (let y = 20; y < 44; y++) {
        for (let x = 8; x < 24; x++) {
          const o = (y * 64 + x) * 4;
          shallowR += f0.pixels[o] ?? 0;
          shallowB += f0.pixels[o + 2] ?? 0;
        }
        for (let x = 40; x < 56; x++) {
          const o = (y * 64 + x) * 4;
          deepR += f0.pixels[o] ?? 0;
          deepB += f0.pixels[o + 2] ?? 0;
        }
      }
      // Shallow seabed transmits warm red/yellow sand; deep ocean absorbs red strongly via Beer-Lambert.
      expect(shallowR / Math.max(shallowB, 1)).toBeGreaterThan((deepR / Math.max(deepB, 1)) * 1.35);

      let diffSum = 0;
      for (let i = 0; i < f0.pixels.length; i += 4) {
        diffSum +=
          Math.abs((f0.pixels[i] ?? 0) - (f1.pixels[i] ?? 0)) +
          Math.abs((f0.pixels[i + 1] ?? 0) - (f1.pixels[i + 1] ?? 0)) +
          Math.abs((f0.pixels[i + 2] ?? 0) - (f1.pixels[i + 2] ?? 0));
      }
      expect(diffSum).toBeGreaterThan(200);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
