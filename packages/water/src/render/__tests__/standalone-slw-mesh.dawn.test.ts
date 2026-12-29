import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, transformGeometry } from '@forgeax/engine-geometry';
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
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  createWaterMaterialAsset,
  WaterBodyInstance,
  WaterTerrainProvider,
  WaterZoneInstance,
} from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function makeXzPlane(width: number, depth: number) {
  return transformGeometry(createPlaneGeometry(width, depth, 1, 1).unwrap(), {
    euler: [-Math.PI / 2, 0, 0],
  }).unwrap();
}

function averageRegionRgb(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      r += pixels[o] ?? 0;
      g += pixels[o + 1] ?? 0;
      b += pixels[o + 2] ?? 0;
      count++;
    }
  }
  return count > 0 ? [r / count, g / count, b / count] : [0, 0, 0];
}

describe('Standalone MeshRenderer Single-Layer Water (Dawn Metal GPU)', () => {
  it('renders zero-pack standalone SLW MeshRenderer at multiple elevations in forward & deferred and retires cleanly on despawn', async () => {
    const renderSteppedPools = async (
      renderPath: 'forward' | 'deferred',
      absorptionPerM: readonly [number, number, number],
    ) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });

      try {
        const bedMesh = assets.create(makeXzPlane(14, 14)).unwrap();
        const waterMesh = assets.create(makeXzPlane(14, 14)).unwrap();
        const whiteBedMat = assets
          .create(
            Materials.standard({
              baseColor: [0.95, 0.95, 0.95, 1],
              roughness: 0.9,
              metallic: 0,
            }),
          )
          .unwrap();
        // Zero textures supplied, zero WaterZone / WaterBody entities: engine binds procedural defaults.
        const slwMat = assets
          .create(
            createWaterMaterialAsset({
              kind: 'custom',
              overrides: {
                absorptionDistanceM: absorptionPerMToDistanceM(absorptionPerM),
                absorptionScale: 1.0,
                scatteringScalePerM: 0.01,
                waterRoughness: 0.03,
                nearNormalStrength: 0.15,
                enableOceanFoam: 0.0,
                foamOpacity: 0.0,
                causticsMaxIntensity: 0.0,
              },
            }),
          )
          .unwrap();

        // Left terrace: shallow (0.12 m column), water at y = 0.0, bed at y = -0.12
        world
          .spawn(
            { component: Transform, data: { pos: [-8, -0.12, 0] } },
            { component: MeshFilter, data: { assetHandle: bedMesh } },
            { component: MeshRenderer, data: { materials: [whiteBedMat] } },
          )
          .unwrap();
        const shallowWater = world
          .spawn(
            { component: Transform, data: { pos: [-8, 0.0, 0] } },
            { component: MeshFilter, data: { assetHandle: waterMesh } },
            { component: MeshRenderer, data: { materials: [slwMat] } },
          )
          .unwrap();

        // Right terrace: elevated & deep (2.0 m column), water at y = 2.0, bed at y = 0.0
        world
          .spawn(
            { component: Transform, data: { pos: [8, 0.0, 0] } },
            { component: MeshFilter, data: { assetHandle: bedMesh } },
            { component: MeshRenderer, data: { materials: [whiteBedMat] } },
          )
          .unwrap();
        const deepWater = world
          .spawn(
            { component: Transform, data: { pos: [8, 2.0, 0] } },
            { component: MeshFilter, data: { assetHandle: waterMesh } },
            { component: MeshRenderer, data: { materials: [slwMat] } },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.08, -0.98, -0.08]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: new Float32Array([0.45, 0.55, 0.65]), intensity: 0.35 },
          })
          .unwrap();

        const eye: [number, number, number] = [0, 18, 0.2];
        const target: [number, number, number] = [0, 1.0, 0];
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
                ...perspective({ fov: Math.PI / 2.6, aspect: 1, near: 0.2, far: 200 }),
                clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        const W = 96;
        const H = 96;
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.1, renderPath }).unwrap();
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.3, renderPath }).unwrap();
        host
          .renderWorld(world, {
            width: W,
            height: H,
            elapsedSeconds: 0.5,
            renderPath,
            readbackTicketId: 6101,
          })
          .unwrap();
        const activeDuringWater = host.waterSystems.surfaceSync.hasSurfaces;
        const rb = (await host.readbackTicket(6101)).unwrap();

        // Camera looks down -Y with up [0, 0, -1], so -X (shallow) is left and +X (deep) is right.
        const shallowRgb = averageRegionRgb(rb.pixels, W, 14, 34, 34, 62);
        const deepRgb = averageRegionRgb(rb.pixels, W, 62, 34, 82, 62);

        // Despawn both standalone SLW meshes and release their material to verify clean retirement.
        world.despawn(shallowWater);
        world.despawn(deepWater);
        assets.release(slwMat).unwrap();
        propagateTransforms(world);
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.7, renderPath }).unwrap();
        const activeAfterDespawn = host.waterSystems.surfaceSync.hasSurfaces;

        return { shallowRgb, deepRgb, activeDuringWater, activeAfterDespawn };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    for (const renderPath of ['forward', 'deferred'] as const) {
      const cyan = await renderSteppedPools(renderPath, [3.2, 0.05, 0.05]);
      expect(cyan.activeDuringWater, `${renderPath}: standalone SLW active`).toBe(true);
      expect(cyan.activeAfterDespawn, `${renderPath}: standalone SLW retired after despawn`).toBe(
        false,
      );
      // Deep elevated pool (y=2.0, 2.0m column) shows strong cyan absorption (B >> R)
      expect(
        cyan.deepRgb[2] - cyan.deepRgb[0],
        `${renderPath}: deep cyan B-R (${cyan.deepRgb.join(',')})`,
      ).toBeGreaterThan(25);
      // Shallow lower pool (y=0.0, 0.12m column) absorbs much less red than deep elevated pool
      expect(
        cyan.shallowRgb[0] - cyan.deepRgb[0],
        `${renderPath}: shallow red (${cyan.shallowRgb[0]}) > deep red (${cyan.deepRgb[0]})`,
      ).toBeGreaterThan(15);

      const amber = await renderSteppedPools(renderPath, [0.05, 0.05, 3.2]);
      expect(
        amber.deepRgb[0] - amber.deepRgb[2],
        `${renderPath}: deep amber R-B (${amber.deepRgb.join(',')})`,
      ).toBeGreaterThan(25);
    }
  }, 90_000);

  it('coexists cleanly with a waving ocean WaterBody without wave contamination or Y snapping', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const pkgId = definePackageId('01900000-0000-7000-8000-00000000c0e1', 'slw-coexist');
      const oceanMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
      const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
      const wavesGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/waves'));

      const oceanMat = toRuntimeSlwMaterialAsset('ocean', {
        absorptionDistanceM: absorptionPerMToDistanceM([3.5, 0.05, 0.05]),
        absorptionScale: 1.0,
        scatteringScalePerM: 0.01,
        enableWaves: 1.0,
        enableOceanFoam: 0.0,
        foamOpacity: 0.0,
        causticsMaxIntensity: 0.0,
      });

      const { guidOf } = await publishStage2WaterPack(
        assets,
        pkgId,
        {
          'water/zone': {
            kind: 'water-zone',
            extentM: { spanXM: 128, spanZM: 128 },
            tileSizeM: 16,
            tessellationFactor: 6,
            lodScale: 1,
            waterInfo: {
              resolution: { widthPx: 256, heightPx: 256 },
              format: 'rgba16f',
              blurRadius: 0,
              localTessellation: false,
            },
          },
          'water/waves': {
            kind: 'water-wave-set',
            waveSource: {
              kind: 'generated',
              seed: 7,
              generatorConfig: {
                count: 8,
                amplitudeMinM: 0.05,
                amplitudeMaxM: 0.35,
              },
            },
          },
          'water/ocean': {
            kind: 'water-body',
            type: 'ocean',
            zoneGuid,
            waveSetGuid: wavesGuid,
            surfaceMaterialGuid: oceanMatGuid,
            fixedWaterDepthM: 1.8,
            oceanExtentM: [128, 128],
          },
        },
        [{ guid: oceanMatGuid, asset: oceanMat }],
      );

      const whiteMat = assets
        .create(
          Materials.standard({
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.9,
            metallic: 0,
          }),
        )
        .unwrap();

      // Seabed at y = -1.8 below ocean (y = 0)
      const oceanBedMesh = assets.create(makeXzPlane(120, 120)).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, -1.8, 0] } },
          { component: MeshFilter, data: { assetHandle: oceanBedMesh } },
          { component: MeshRenderer, data: { materials: [whiteMat] } },
          { component: WaterTerrainProvider, data: {} },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: WaterZoneInstance,
            data: { zone: runtimeAssetReference(assets, guidOf('water/zone')) },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: WaterBodyInstance,
            data: { body: runtimeAssetReference(assets, guidOf('water/ocean')) },
          },
        )
        .unwrap();

      // Elevated standalone SLW pool at y = 6.0 over a white deck at y = 4.2 (1.8 m amber water column).
      // If waterDeformationInput leaked ocean body 0 flags, this surface would snap down to y = 0 behind the deck!
      const deckMesh = assets.create(makeXzPlane(10, 10)).unwrap();
      const poolMesh = assets.create(makeXzPlane(9.6, 9.6)).unwrap();
      const amberPoolMat = assets
        .create(
          createWaterMaterialAsset({
            kind: 'custom',
            overrides: {
              absorptionDistanceM: absorptionPerMToDistanceM([0.05, 0.05, 3.5]),
              absorptionScale: 1.0,
              scatteringScalePerM: 0.01,
              waterRoughness: 0.03,
              nearNormalStrength: 0.1,
              enableOceanFoam: 0.0,
              foamOpacity: 0.0,
              causticsMaxIntensity: 0.0,
            },
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 4.2, 0] } },
          { component: MeshFilter, data: { assetHandle: deckMesh } },
          { component: MeshRenderer, data: { materials: [whiteMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 6.0, 0] } },
          { component: MeshFilter, data: { assetHandle: poolMesh } },
          { component: MeshRenderer, data: { materials: [amberPoolMat] } },
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.08, -0.98, -0.08]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
            castShadow: false,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.45, 0.55, 0.65]), intensity: 0.35 },
        })
        .unwrap();

      const eye: [number, number, number] = [0, 22, 0.2];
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
              ...perspective({ fov: Math.PI / 2.5, aspect: 1, near: 0.2, far: 200 }),
              clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      const W = 96;
      const H = 96;
      host
        .renderWorld(world, { width: W, height: H, elapsedSeconds: 0.2, renderPath: 'deferred' })
        .unwrap();
      host
        .renderWorld(world, { width: W, height: H, elapsedSeconds: 0.5, renderPath: 'deferred' })
        .unwrap();
      host
        .renderWorld(world, {
          width: W,
          height: H,
          elapsedSeconds: 0.8,
          renderPath: 'deferred',
          readbackTicketId: 6102,
        })
        .unwrap();
      const rb = (await host.readbackTicket(6102)).unwrap();

      // Center pixels cover the elevated y=6.0 standalone amber pool; outer corners cover the y=0 cyan ocean.
      const poolRgb = averageRegionRgb(rb.pixels, W, 38, 38, 58, 58);
      const oceanRgb = averageRegionRgb(rb.pixels, W, 6, 6, 22, 22);

      expect(
        poolRgb[0] - poolRgb[2],
        `coexistence elevated amber pool R-B (${poolRgb.join(',')}) ocean=(${oceanRgb.join(',')})`,
      ).toBeGreaterThan(20);
      expect(
        oceanRgb[2] - oceanRgb[0],
        `coexistence surrounding cyan ocean B-R (${oceanRgb.join(',')})`,
      ).toBeGreaterThan(20);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 90_000);
});
