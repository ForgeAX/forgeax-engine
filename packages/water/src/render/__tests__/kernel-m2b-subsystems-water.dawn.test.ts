// Water on KernelRenderHost, on a real device: Stage-2 underwater optics, two bodies at
// their own levels, and the Single Layer Water surface with bathymetry and cooked waves.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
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
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { ok, type TerrainAsset, type TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel as createDawnKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { WaterContent } from '../../content';
import { WaterBodyInstance, WaterTerrainProvider, WaterZoneInstance } from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function mkPt(inputKey: number, x: number, z: number, depthM = 4) {
  return {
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
    depthM,
    velocityMPerSec: 0,
    audioIntensity: 0,
  };
}

function makeUniformTexture(size: number, rgb: readonly [number, number, number]): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    width: size,
    height: size,
    format: 'rgba8unorm',
    colorSpace: 'srgb',
    data,
  } as unknown as TextureAsset;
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
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const pkgId = definePackageId('01900000-0000-7000-8000-00000000b201', 'm2b-underwater');
      const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
      const { guidOf } = await publishStage2WaterPack(assets, pkgId, {
        'water/zone': {
          kind: 'water-zone',
          extentM: { spanXM: 128, spanZM: 128 },
          tileSizeM: 16,
          tessellationFactor: 4,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 128, heightPx: 128 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: false,
          },
        },
        'water/ocean': {
          kind: 'water-body',
          type: 'ocean',
          zoneGuid,
          underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
          baseHeightM: 0,
          overlapPriority: 0,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: {
            type: 'box',
            enabled: true,
            collisionHalfExtentsM: [64, 64],
            collisionHalfHeightM: 16,
            collisionGroups: 0x0002_ffff,
          },
          queryFootprint: [
            [48, 48],
            [52, 48],
            [52, 52],
            [48, 52],
          ],
          spline: {
            closed: true,
            points: [mkPt(0, 48, 48), mkPt(1, 52, 48), mkPt(2, 52, 52), mkPt(3, 48, 52)],
          },
          oceanExtentM: [128, 128],
          fixedWaterDepthM: 4,
        },
      });
      const seaZoneHandle = runtimeAssetReference(assets, guidOf('water/zone-sea'));
      const lakeZoneHandle = runtimeAssetReference(assets, guidOf('water/zone-lake'));
      const oceanHandle = runtimeAssetReference(assets, guidOf('water/ocean'));

      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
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
      // Seabed slab at y = -3.2.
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
          { component: WaterTerrainProvider, data: {} },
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
      propagateTransforms(world);

      // Dry baseline without water body.
      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.25 }).unwrap();
      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.5, readbackTicketId: 4301 })
        .unwrap();
      const dryImg = (await host.readbackTicket(4301)).unwrap();
      const [dryR, , dryB] = meanRgb(dryImg.pixels);

      // Spawn WaterZoneInstance + WaterBodyInstance at y = 0 -> camera at y = -1.6 is underwater.
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterZoneInstance, data: { zone: seaZoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([100, 0, 0]) } },
          { component: WaterZoneInstance, data: { zone: lakeZoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: oceanHandle } },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.75 }).unwrap();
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
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const pkgId = definePackageId('01900000-0000-7000-8000-00000000b202', 'm2b-two-levels');
      const seaZoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone-sea'));
      const lakeZoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone-lake'));
      const { guidOf } = await publishStage2WaterPack(assets, pkgId, {
        'water/zone-sea': {
          kind: 'water-zone',
          extentM: { spanXM: 64, spanZM: 64 },
          tileSizeM: 16,
          tessellationFactor: 4,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 128, heightPx: 128 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: false,
          },
        },
        'water/zone-lake': {
          kind: 'water-zone',
          extentM: { spanXM: 64, spanZM: 64 },
          tileSizeM: 16,
          tessellationFactor: 4,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 128, heightPx: 128 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: false,
          },
        },
        'water/ocean': {
          kind: 'water-body',
          type: 'ocean',
          zoneGuid: seaZoneGuid,
          underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
          baseHeightM: 0,
          overlapPriority: 0,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: {
            type: 'box',
            enabled: true,
            collisionHalfExtentsM: [32, 32],
            collisionHalfHeightM: 16,
            collisionGroups: 0x0002_ffff,
          },
          queryFootprint: [
            [24, 24],
            [28, 24],
            [28, 28],
            [24, 28],
          ],
          spline: {
            closed: true,
            points: [mkPt(0, 24, 24), mkPt(1, 28, 24), mkPt(2, 28, 28), mkPt(3, 24, 28)],
          },
          oceanExtentM: [64, 64],
          fixedWaterDepthM: 4,
        },
        'water/lake': {
          kind: 'water-body',
          type: 'lake',
          zoneGuid: lakeZoneGuid,
          underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
          baseHeightM: 10,
          overlapPriority: 1,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: {
            type: 'polygon',
            enabled: true,
            channelDepthM: 4,
            collisionGroups: 0x0002_ffff,
          },
          queryFootprint: [
            [-15, -15],
            [15, -15],
            [15, 15],
            [-15, 15],
          ],
          spline: {
            closed: true,
            points: [mkPt(0, -15, -15), mkPt(1, 15, -15), mkPt(2, 15, 15), mkPt(3, -15, 15)],
          },
          fixedWaterDepthM: 4,
        },
      });
      const zoneHandle = runtimeAssetReference(assets, guidOf('water/zone'));
      const ocean = runtimeAssetReference(assets, guidOf('water/ocean'));
      const lake = runtimeAssetReference(assets, guidOf('water/lake'));

      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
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
        [60, -3.2],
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
            { component: WaterTerrainProvider, data: {} },
          )
          .unwrap();
      }
      let camera: EntityHandle | undefined;
      let ticket = 4350;
      const blueOverRed = async (eye: [number, number, number]) => {
        const target: [number, number, number] = [eye[0], eye[1] - 0.9, eye[2] - 5];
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
        propagateTransforms(world);
        host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.5 }).unwrap();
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
      const betweenEye: [number, number, number] = [60, -1.6, 5];
      const drySea = await blueOverRed(seaEye);
      const dryLake = await blueOverRed(lakeEye);
      const dryBetween = await blueOverRed(betweenEye);

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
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
      propagateTransforms(world);

      const wetSea = await blueOverRed(seaEye);
      const seaStatus = host.getSubsystemsStatus();
      expect(seaStatus.waterBodies).toBe(2);
      expect(seaStatus.waterBodiesDropped).toBe(0);
      expect(seaStatus.waterLevel).toBeCloseTo(0, 4);
      expect(wetSea).toBeGreaterThan(drySea * 1.4);

      // 8.4 m is above the sea and below the 10 m lake surface: only the lake submerges this eye.
      const wetLake = await blueOverRed(lakeEye);
      expect(host.getSubsystemsStatus().waterLevel).toBeCloseTo(10, 4);
      expect(wetLake).toBeGreaterThan(dryLake * 1.4);

      // The same height over the ocean is above its surface and outside the lake.
      const aboveSea = await blueOverRed([0, 8.4, 5]);
      expect(aboveSea).toBeLessThan(wetSea);

      // Between the ocean level (y = 0) and outside the raised lake footprint (x = 60, y = 1.6) stays dry.
      expect(await blueOverRed(betweenEye)).toBeLessThan(dryBetween * 1.2);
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
    const world = new World({ assets });

    try {
      const sandTex = assets.create(makeUniformTexture(16, [242, 209, 140]) as never).unwrap();
      const sandMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            baseColorTexture: sandTex as never,
            roughness: 0.9,
            metallic: 0,
          }),
        )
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
          layers: [{ material: sandMat, blend: 'weight', period: 4 }],
          materialEncoding: { kind: 'weights' },
          heightRange: [-10.5, 0.5],
          sections: [],
          grids: [],
        } as unknown as TerrainAsset)
        .unwrap();

      const pkgId = definePackageId('01900000-0000-7000-8000-00000000b203', 'm2b-slw-waves');
      const slwGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/slw'));
      const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
      const waveGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/waves'));

      const slwMat = toRuntimeSlwMaterialAsset('ocean', {
        absorptionDistanceM: absorptionPerMToDistanceM([0.95, 0.14, 0.03]),
        absorptionScale: 1.0,
        scatteringScalePerM: 0.09,
        scatteringColor: [0.22, 0.67, 1.0],
        waterRoughness: 0.04,
        enableWaves: 1.0,
        foamOpacity: 0.3,
      });

      const { guidOf } = await publishStage2WaterPack(
        assets,
        pkgId,
        {
          'water/zone': {
            kind: 'water-zone',
            extentM: { spanXM: 64, spanZM: 64 },
            tileSizeM: 16,
            tessellationFactor: 6,
            lodScale: 1,
            waterInfo: {
              resolution: { widthPx: 128, heightPx: 128 },
              format: 'rgba16f',
              blurRadius: 0,
              localTessellation: false,
            },
          },
          'water/waves': {
            kind: 'water-wave-set',
            waveSource: {
              kind: 'generated',
              seed: 42,
              generatorId: 'custom-gerstner-test',
              generatorVersion: '1',
              generatorConfig: {},
            },
            maxWaveHeightM: 0.5,
            timeSource: 'fixed-step',
          },
          'water/ocean': {
            kind: 'water-body',
            type: 'ocean',
            zoneGuid,
            baseHeightM: 0,
            overlapPriority: 0,
            surfaceMaterialGuid: slwGuid,
            waveSetGuid: waveGuid,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: { type: 'none', enabled: false },
            queryFootprint: [
              [24, 24],
              [28, 24],
              [28, 28],
              [24, 28],
            ],
            spline: {
              closed: true,
              points: [
                mkPt(0, 24, 24, 10),
                mkPt(1, 28, 24, 10),
                mkPt(2, 28, 28, 10),
                mkPt(3, 24, 28, 10),
              ],
            },
            oceanExtentM: [64, 64],
            fixedWaterDepthM: 10,
          },
        },
        [{ guid: slwGuid, asset: slwMat }],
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
      );
      const zoneHandle = runtimeAssetReference(assets, guidOf('water/zone'));
      const oceanHandle = runtimeAssetReference(assets, guidOf('water/ocean'));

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
          { component: Transform, data: { pos: new Float32Array([-12, 0, -12]) } },
          { component: Terrain, data: { asset: terrainHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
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
      propagateTransforms(world);

      // Prime Frame-0 world bind + procedural water texture bake before sampling t = 0.2s and 1.9s.
      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.05 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.1 }).unwrap();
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
