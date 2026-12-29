// Round 7 Atmosphere x Water GPU regression suite on Dawn Metal GPU:
//   1. SkyView LUT & horizon continuity (zero black band across sky-to-ocean transition)
//   2. Real-time SkyLight 128x128 cubemap captures VolumetricCloudLayer and water reflects clouds
//   3. Mid/far ocean surface maintains non-flat rotated anti-tiled wave normals
//   4. PlanarReflection capture excludes coplanar SLW lake water (zero diagonal self-reflection)

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  perspective,
  Skylight,
  samplerContribution,
  TONEMAP_ACES_FILMIC,
  TONEMAP_NONE,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine-render';
import { cloudMaterialKind } from '@forgeax/engine-render/authoring';
import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { lightingKernel } from '../../../../render/src/cloud/lighting/__tests__/lighting-rhi.fixture';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  constantVolume,
  materialGuid,
  programFixture,
} from '../../../../runtime/src/__tests__/helpers/volume-material';
import { WaterContent } from '../../content';
import { WaterBodyInstance, WaterTerrainProvider, WaterZoneInstance } from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

// A broken layer lets the same reflection contain clear sky and lit cloud.
// Cloud streets repeat every four layer thicknesses with a 45% horizontal fill.
async function brokenLayer() {
  const { assets } = await programFixture(
    {
      extinction: { kind: 'scalar', unit: 'm^-1', default: 0.015 },
      coverage: { kind: 'scalar', unit: 'unitless', default: 0.45 },
      spacing: { kind: 'scalar', unit: 'm', default: 4 * 2400 },
    },
    {},
    `
    fn evaluateConservativeDensity(ctx: VolumeContext,p:VolumeParameters)->vec4f {
      let wrapped=abs(fract(ctx.positionMeters.x / p.spacing)-0.5);
      return vec4f(select(0.0,1.0,wrapped<p.coverage*0.5),0,0,0);
    }
    fn evaluateVolume(ctx:VolumeContext,p:VolumeParameters,d:vec4f)->VolumeSample {
      return VolumeSample(vec3f(p.extinction*d.x),vec3f(1),vec3f(0),1.0);
    }`,
    {},
    { conservative: true, raymarchShadow: true },
  );
  return { assets, material: (await assets.load(materialGuid, cloudMaterialKind)).unwrap() };
}

function mkPt(inputKey: number, x: number, z: number, depthM = 18) {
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

async function createPublishedWaterHandles(
  assets: ReturnType<typeof createWaterAssetRegistry>,
  bodyType: 'ocean' | 'lake',
  immersion = false,
) {
  const pkgId = definePackageId('01900000-0000-7000-8000-00000000b777');
  const matGuid = AssetGuid.format(AssetGuid.derive(pkgId, `materials/${bodyType}`));
  const farGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/far'));
  const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));

  const sharedOverrides = {
    absorptionDistanceM: absorptionPerMToDistanceM([0.35, 0.14, 0.08]),
    absorptionScale: 1.0,
    scatteringScalePerM: 0.032,
    scatteringColor: [0.25, 0.625, 1.0] as const,
    waterRoughness: 0.03,
    nearNormalStrength: 0.45,
    nearWaterScaleM: 11.0,
    distantNormalStrength: 0.42,
    distantWaterScaleM: 90.0,
    distantNormalStrengthB: 0.35,
    waterDistantNormalOffsetM: 35.0,
    waterDistantNormalLengthM: 120.0,
    enableOceanFoam: 0.0,
    foamOpacity: 0.0,
  };

  const surfaceMat = toRuntimeSlwMaterialAsset(bodyType, sharedOverrides);
  const farMat = toRuntimeSlwMaterialAsset('far-mesh', sharedOverrides);

  const points =
    bodyType === 'ocean'
      ? [mkPt(0, 200, 200), mkPt(1, 204, 200), mkPt(2, 204, 204), mkPt(3, 200, 204)]
      : [mkPt(0, -60, -60), mkPt(1, 60, -60), mkPt(2, 60, 60), mkPt(3, -60, 60)];
  const footprint =
    bodyType === 'ocean'
      ? ([
          [200, 200],
          [204, 200],
          [204, 204],
          [200, 204],
        ] as const)
      : ([
          [-60, -60],
          [60, -60],
          [60, 60],
          [-60, 60],
        ] as const);

  const { guidOf } = await publishStage2WaterPack(
    assets,
    pkgId,
    {
      'water/zone': {
        kind: 'water-zone',
        extentM: { spanXM: 512, spanZM: 512 },
        tileSizeM: 16,
        tessellationFactor: 8,
        lodScale: 1,
        farMaterialGuid: farGuid,
        waterInfo: {
          resolution: { widthPx: 256, heightPx: 256 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: true,
        },
        ...(bodyType === 'ocean' ? { farExtentM: { spanXM: 16384, spanZM: 16384 } } : {}),
      },
      'water/body': {
        kind: 'water-body',
        type: bodyType,
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        spline: {
          closed: true,
          points,
        },
        surfaceMaterialGuid: matGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        ...(immersion
          ? { underwaterPostProcessMaterialGuid: WaterContent.materials.underwater }
          : {}),
        collision: immersion
          ? {
              type: 'box',
              enabled: true,
              collisionHalfExtentsM: [256, 256],
              collisionHalfHeightM: 18,
              collisionGroups: 0x0002_ffff,
            }
          : { type: 'none', enabled: false },
        queryFootprint: footprint,
        ...(bodyType === 'ocean' ? { oceanExtentM: [512, 512] } : {}),
        fixedWaterDepthM: 18,
      },
    },
    [
      { guid: matGuid, asset: surfaceMat },
      { guid: farGuid, asset: farMat },
    ],
  );

  return {
    zoneHandle: (await assets.load(guidOf('water/zone'), 'water-zone')).unwrap(),
    bodyHandle: (await assets.load(guidOf('water/body'), 'water-body')).unwrap(),
  };
}

function rowMeanRgb(
  pixels: Uint8Array,
  width: number,
  y: number,
  x0: number,
  x1: number,
): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let x = x0; x < x1; x++) {
    const o = (y * width + x) * 4;
    r += pixels[o] ?? 0;
    g += pixels[o + 1] ?? 0;
    b += pixels[o + 2] ?? 0;
    n += 1;
  }
  return [r / Math.max(n, 1), g / Math.max(n, 1), b / Math.max(n, 1)];
}

describe('Round 7 Atmosphere x Water GPU regressions (Dawn Metal)', () => {
  it('crosses the SLW near plane at an angle and occludes direct tracing with water depth', {
    timeout: 180_000,
  }, async () => {
    const { kernel, capture, dispose } = await lightingKernel();
    const host = createWaterKernelHost(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const volume = await constantVolume(0.003, [0.002, 0, 0]);
    const assets = createWaterAssetRegistry(volume.assets);
    const world = new World({ assets });
    try {
      const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(assets, 'ocean', true);
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      const owner = world
        .spawn(
          {
            component: VolumetricCloudLayer,
            data: { material: volume.material, bottomMeters: 800, thicknessMeters: 2500 },
          },
          { component: VolumetricCloudRendering, data: { mode: 0 } },
        )
        .unwrap();
      const eye: [number, number, number] = [0, 2, 0];
      const camera = world
        .spawn(
          {
            component: Transform,
            data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [4, 6, -10], [0, 1, 0]) },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 100000 }),
              clearColor: [0, 0, 0, 1],
              antialias: 0,
              bloom: 0,
              exposure: 1,
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();
      let ticket = 7100;
      const view = () =>
        Object.values(host.getSubsystemsStatus().volumetricCloud.feature?.views ?? {})[0];
      const draw = async (height: number, label: string) => {
        world.set(camera, Transform, { pos: [0, height, 0] }).unwrap();
        propagateTransforms(world).unwrap();
        const options = { width: 96, height: 96, elapsedSeconds: 1 };
        host.renderWorld(world, options).unwrap();
        const previous = view()?.frame ?? 0;
        const id = ++ticket;
        await capture(label, () =>
          host.renderWorld(world, { ...options, readbackTicketId: id }).unwrap(),
        );
        const pixels = (await host.readbackTicket(id)).unwrap().pixels;
        expect(view()?.frame).toBe(previous + 1);
        const names = host.getExecutedPassNames();
        expect(names.filter((p) => p === 'cloud-layer-trace')).toHaveLength(1);
        expect(names).toContain('water-slw-inner-color');
        return { names, red: rowMeanRgb(pixels, 96, 12, 34, 62)[0] };
      };
      for (const [height, label] of [
        [2, 'above'],
        [0.06, 'crossing'],
        [-1, 'under'],
        [0.06, 'emerging'],
        [2, 'dry'],
      ] as const) {
        const { names, red } = await draw(height, `slw-cloud-${label}`);
        const slw = names.indexOf('water-slw-inner-color');
        const refraction = names.indexOf('cloud-layer-refraction');
        expect(host.waterSystems.underwaterStatus.cameraUnderwater).toBe(height < 0);
        expect(names.filter((p) => p === 'cloud-layer-transport')).toHaveLength(1);
        expect(names.indexOf('cloud-layer-transport')).toBeLessThan(slw);
        expect(view()?.historyUsed).toBe(true);
        expect(names.filter((p) => p === 'cloud-layer-resolve')).toHaveLength(1);
        expect(names.indexOf('cloud-layer-resolve') < slw).toBe(height < 0);
        expect(refraction >= 0).toBe(height === 0.06);
        if (refraction >= 0) {
          expect(refraction).toBeGreaterThan(names.indexOf('cloud-layer-transport'));
          expect(refraction).toBeLessThan(slw);
        }
        if (height > 0) expect(red).toBeGreaterThan(30);
      }
      // With immersion processing disabled, an upward ray still hits the
      // underside. Tracing against the opaque snapshot leaks the red cloud.
      world.set(owner, VolumetricCloudRendering, { volumetricRenderTarget: false }).unwrap();
      world.set(camera, Camera, { postProcessing: false }).unwrap();
      const sky = await draw(2, 'slw-cloud-direct-above');
      const below = await draw(-1, 'slw-cloud-direct-under');
      expect(below.names).not.toContain('cloud-layer-refraction');
      expect(below.names).not.toContain('cloud-layer-resolve');
      expect(host.getSubsystemsStatus().volumetricCloud.feature?.historyBytes).toBe(0);
      expect(below.names.indexOf('cloud-layer-trace')).toBeGreaterThan(
        below.names.indexOf('water-slw-inner-color'),
      );
      expect(sky.red).toBeGreaterThan(30);
      expect(below.red).toBeLessThan(sky.red / 2);
    } finally {
      host.dispose();
      assets.dispose();
      await dispose();
    }
  });

  it('maintains seamless sky-to-ocean horizon continuity, reflects VolumetricClouds via SkyLight cubemap, and keeps far ocean wave normal variance', {
    timeout: 180_000,
  }, async () => {
    const W = 256;
    const H = 160;
    const renderOceanCase = async (withClouds: boolean) => {
      const { kernel, capture, dispose } = await lightingKernel();
      const host = createWaterKernelHost(kernel, {
        renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const volume = withClouds ? await brokenLayer() : undefined;
      const assets = createWaterAssetRegistry(volume?.assets);
      if (!volume) assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(assets, 'ocean');
        const bedMesh = assets.create(createBoxGeometry(3200, 1, 3200).unwrap()).unwrap();
        const bedMat = assets
          .create(Materials.standard({ baseColor: [0.02, 0.04, 0.07, 1], roughness: 0.95 }))
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, -18.5, 0] } },
            { component: MeshFilter, data: { assetHandle: bedMesh } },
            { component: MeshRenderer, data: { materials: [bedMat] } },
            { component: WaterTerrainProvider, data: {} },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: WaterZoneInstance, data: { zone: zoneHandle } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: WaterBodyInstance, data: { body: bodyHandle } },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [0.35, -0.45, -0.82],
              color: [1.0, 0.94, 0.86],
              intensity: 10,
              castShadow: false,
            },
          })
          .unwrap();
        world.spawn({ component: Atmosphere, data: {} }).unwrap();
        world
          .spawn({ component: Skylight, data: { intensity: 1.0, realTimeCapture: true } })
          .unwrap();
        if (volume) {
          world
            .spawn({
              component: VolumetricCloudLayer,
              data: {
                enabled: true,
                bottomMeters: 1200,
                thicknessMeters: 2400,
                material: volume.material,
              },
            })
            .unwrap();
        }

        const eye: [number, number, number] = [0, 12, 40];
        const target: [number, number, number] = [0, 11.5, -200];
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
                ...perspective({ fov: Math.PI / 3.5, aspect: W / H, near: 0.25, far: 3200 }),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_ACES_FILMIC,
              },
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();

        // Render 3 frames so Frame-0 world bind, procedural normal bake, and cloud IBL capture settle.
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.2 }).unwrap();
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.5 }).unwrap();
        await capture(withClouds ? 'ocean-clouds' : 'ocean-clear', () =>
          host
            .renderWorld(world, { width: W, height: H, elapsedSeconds: 0.8, readbackTicketId: 101 })
            .unwrap(),
        );
        const pixels = (await host.readbackTicket(101)).unwrap().pixels;
        const cloudActive = host.getSubsystemsStatus().volumetricCloud.active;
        return { pixels, cloudActive };
      } finally {
        host.dispose();
        await dispose();
      }
    };

    const clear = await renderOceanCase(false);
    const cloudy = await renderOceanCase(true);
    expect(clear.cloudActive).toBe(false);
    expect(cloudy.cloudActive).toBe(true);

    const upperSky = rowMeanRgb(clear.pixels, W, 30, 64, 192);
    const upperSkyLuma = 0.2126 * upperSky[0] + 0.7152 * upperSky[1] + 0.0722 * upperSky[2];
    expect(upperSkyLuma).toBeGreaterThan(40);
    let minHorizonLuma = Number.POSITIVE_INFINITY;
    for (let y = 55; y <= 84; y++) {
      const rgb = rowMeanRgb(clear.pixels, W, y, 64, 192);
      const luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
      if (luma < minHorizonLuma) minHorizonLuma = luma;
    }
    expect(minHorizonLuma).toBeGreaterThan(upperSkyLuma * 0.35);

    let waterRgbDiff = 0;
    let waterSamples = 0;
    let clearWaterR = 0;
    let clearWaterB = 0;
    let cloudyWaterR = 0;
    let cloudyWaterB = 0;
    const midRowLuma: number[] = [];
    for (let y = 96; y <= 148; y++) {
      for (let x = 24; x < W - 24; x++) {
        const o = (y * W + x) * 4;
        const cr = clear.pixels[o] ?? 0;
        const cg = clear.pixels[o + 1] ?? 0;
        const cb = clear.pixels[o + 2] ?? 0;
        const kr = cloudy.pixels[o] ?? 0;
        const kg = cloudy.pixels[o + 1] ?? 0;
        const kb = cloudy.pixels[o + 2] ?? 0;
        waterRgbDiff += Math.abs(kr - cr) + Math.abs(kg - cg) + Math.abs(kb - cb);
        waterSamples += 3;
        clearWaterR += cr;
        clearWaterB += cb;
        cloudyWaterR += kr;
        cloudyWaterB += kb;
        if (y === 108) {
          midRowLuma.push(0.2126 * cr + 0.7152 * cg + 0.0722 * cb);
        }
      }
    }
    expect(waterRgbDiff / waterSamples).toBeGreaterThan(3.0);
    const clearBR = clearWaterB / Math.max(clearWaterR, 1);
    const cloudyBR = cloudyWaterB / Math.max(cloudyWaterR, 1);
    expect(clearBR).toBeGreaterThan(1.5);
    expect(cloudyBR).toBeGreaterThan(1.5);
    expect(Math.abs(cloudyBR - clearBR)).toBeLessThan(0.5);

    const rowMean = midRowLuma.reduce((a, b) => a + b, 0) / midRowLuma.length;
    const rowVar =
      midRowLuma.reduce((acc, v) => acc + (v - rowMean) * (v - rowMean), 0) / midRowLuma.length;
    expect(Math.sqrt(rowVar)).toBeGreaterThan(1.2);
  });

  it('excludes coplanar SLW lake water from PlanarReflection capture (zero diagonal self-reflection)', {
    timeout: 180_000,
  }, async () => {
    const W = 256;
    const H = 160;
    const kernel = await createOwnedHeadlessKernel();
    const host = createWaterKernelHost(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    try {
      const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(assets, 'ocean');
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();

      const bedMesh = assets.create(createBoxGeometry(140, 1, 140).unwrap()).unwrap();
      const bedMat = assets
        .create(Materials.standard({ baseColor: [0.02, 0.03, 0.04, 1], roughness: 0.95 }))
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, -12, 0] } },
          { component: MeshFilter, data: { assetHandle: bedMesh } },
          { component: MeshRenderer, data: { materials: [bedMat] } },
          { component: WaterTerrainProvider, data: {} },
        )
        .unwrap();

      const wallMesh = assets.create(createBoxGeometry(120, 26, 2).unwrap()).unwrap();
      const redMat = assets
        .create(
          Materials.standard({
            baseColor: [1.0, 0.02, 0.02, 1],
            emissive: [1.0, 0.01, 0.01],
            emissiveIntensity: 6.0,
            roughness: 0.4,
          }),
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 13, -32] } },
          { component: MeshFilter, data: { assetHandle: wallMesh } },
          { component: MeshRenderer, data: { materials: [redMat] } },
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: [0.3, -0.7, -0.6],
            color: [1, 1, 1],
            intensity: 6,
            castShadow: false,
          },
        })
        .unwrap();
      world.spawn({ component: Atmosphere, data: {} }).unwrap();
      world.spawn({ component: Skylight, data: { intensity: 1.0 } }).unwrap();

      const eye: [number, number, number] = [0, 10, 42];
      const target: [number, number, number] = [0, 2, -20];
      const cam = world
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
              ...perspective({ fov: Math.PI / 3.5, aspect: W / H, near: 0.25, far: 1600 }),
              antialias: 0,
              bloom: 0,
              exposure: 1.0,
              tonemap: TONEMAP_ACES_FILMIC,
            },
          },
        )
        .unwrap();
      world
        .addComponent(cam, {
          component: PlanarReflection,
          data: {
            normal: [0, 1, 0],
            distance: 0,
            clipBias: 0.008,
            resolutionScale: 0.5,
            generateMipmaps: true,
          },
        })
        .unwrap();
      propagateTransforms(world).unwrap();

      host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.2 }).unwrap();
      host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.5 }).unwrap();
      host
        .renderWorld(world, { width: W, height: H, elapsedSeconds: 0.8, readbackTicketId: 202 })
        .unwrap();
      const pixels = (await host.readbackTicket(202)).unwrap().pixels;

      const measureRedExcess = (x0: number, x1: number) => {
        let sum = 0;
        let count = 0;
        for (let y = 96; y <= 132; y++) {
          for (let x = x0; x <= x1; x++) {
            const o = (y * W + x) * 4;
            const r = pixels[o] ?? 0;
            const g = pixels[o + 1] ?? 0;
            const b = pixels[o + 2] ?? 0;
            sum += Math.max(0, r - Math.max(g, b));
            count += 1;
          }
        }
        return sum / Math.max(count, 1);
      };
      const leftRed = measureRedExcess(48, 112);
      const rightRed = measureRedExcess(144, 208);
      expect(leftRed).toBeGreaterThan(25);
      expect(rightRed).toBeGreaterThan(25);
      expect(Math.abs(leftRed - rightRed)).toBeLessThan(Math.max(leftRed, rightRed) * 0.35);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
