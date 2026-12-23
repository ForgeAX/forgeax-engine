// UE 5.9 above-water Single-Layer Water x SkyAtmosphere aerial perspective + ExponentialHeightFog
// GPU regression suite (Dawn Metal):
//   1. Above-water SLW far ocean (Water_FarMesh) receives continuous SkyAtmosphere aerial
//      perspective + ExponentialHeightFog matching the horizon sky in BOTH Forward and Deferred.
//   2. Submerged shallow seabed is NOT double-fogged (water refracts pre-fog SceneWithoutWater
//      opaque snapshot, then fullscreen fog/aerial composes once over water + terrain).
//   3. Inline `apply_transparent_aerial` (`pvt-expr.wgsl`) preserves warm solar RGB hue instead
//      of collapsing tinted directional sunlight to monochrome luminance.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  Fog,
  FogModeValue,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  samplerContribution,
  TONEMAP_ACES_FILMIC,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { kernelWgslApplyTransparentAerial } from '../../../../shader/src/kernel/shared-pbr-wgsl';
import { WaterBodyInstance, WaterTerrainProvider, WaterZoneInstance } from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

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

function halfToFloat32(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  }
  if (e === 31) {
    return f ? Number.NaN : s ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

function decodeHdrMeanRgb(
  bytes: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { readonly r: number; readonly g: number; readonly b: number; readonly nonFinite: number } {
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  let nonFinite = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      const rv = halfToFloat32(u16[o] ?? 0);
      const gv = halfToFloat32(u16[o + 1] ?? 0);
      const bv = halfToFloat32(u16[o + 2] ?? 0);
      if (!Number.isFinite(rv) || !Number.isFinite(gv) || !Number.isFinite(bv)) {
        nonFinite += 1;
        continue;
      }
      r += rv;
      g += gv;
      b += bv;
      n += 1;
    }
  }
  const inv = 1 / Math.max(n, 1);
  return { r: r * inv, g: g * inv, b: b * inv, nonFinite };
}

function meanRgb8(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { readonly r: number; readonly g: number; readonly b: number } {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      r += pixels[o] ?? 0;
      g += pixels[o + 1] ?? 0;
      b += pixels[o + 2] ?? 0;
      n += 1;
    }
  }
  const inv = 1 / Math.max(n, 1);
  return { r: r * inv, g: g * inv, b: b * inv };
}

async function publishOcean(
  assets: ReturnType<typeof createWaterAssetRegistry>,
  pkgKey: string,
  farSpanM = 48000,
  overrides?: Parameters<typeof toRuntimeSlwMaterialAsset>[1],
) {
  const pkgId = definePackageId('01900000-0000-7000-8000-00000000c888', pkgKey);
  const matGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
  const farGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/far'));
  const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));

  const sharedOverrides = {
    absorptionDistanceM: absorptionPerMToDistanceM([0.38, 0.14, 0.08]),
    absorptionScale: 1.0,
    scatteringScalePerM: 0.028,
    scatteringColor: [0.18, 0.55, 0.95] as const,
    waterRoughness: 0.04,
    nearNormalStrength: 0.18,
    distantNormalStrength: 0.12,
    distantNormalStrengthB: 0.1,
    enableOceanFoam: 0.0,
    foamOpacity: 0.0,
    ...overrides,
  };

  const surfaceMat = toRuntimeSlwMaterialAsset('ocean', sharedOverrides);
  const farMat = toRuntimeSlwMaterialAsset('far-mesh', sharedOverrides);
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
        farExtentM: { spanXM: farSpanM, spanZM: farSpanM },
      },
      'water/body': {
        kind: 'water-body',
        type: 'ocean',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        spline: {
          closed: true,
          points: [mkPt(0, 200, 200), mkPt(1, 204, 200), mkPt(2, 204, 204), mkPt(3, 200, 204)],
        },
        surfaceMaterialGuid: matGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [200, 200],
          [204, 200],
          [204, 204],
          [200, 204],
        ],
        oceanExtentM: [512, 512],
        fixedWaterDepthM: 18,
      },
    },
    [
      { guid: matGuid, asset: surfaceMat },
      { guid: farGuid, asset: farMat },
    ],
  );
  return {
    zoneHandle: runtimeAssetReference(assets, guidOf('water/zone')),
    bodyHandle: runtimeAssetReference(assets, guidOf('water/body')),
  };
}

describe('UE 5.9 above-water SLW fog & aerial perspective order (Dawn Metal)', () => {
  it('applies continuous SkyAtmosphere aerial perspective + ExponentialHeightFog to far ocean (Water_FarMesh) in both Forward and Deferred', {
    timeout: 180_000,
  }, async () => {
    const W = 256;
    const H = 160;
    const renderOceanHorizon = async (renderPath: 'forward' | 'deferred', enableFog: boolean) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const { zoneHandle, bodyHandle } = await publishOcean(
          assets,
          `slw-horizon-${renderPath}-${enableFog ? 'fog' : 'nofog'}`,
          48000,
        );
        const bedMesh = assets.create(createBoxGeometry(4000, 1, 4000).unwrap()).unwrap();
        const bedMat = assets
          .create(Materials.standard({ baseColor: [0.02, 0.03, 0.05, 1], roughness: 0.95 }))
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
              direction: [0.25, -0.22, -0.94],
              color: [1.0, 0.72, 0.42],
              intensity: 10,
              castShadow: false,
            },
          })
          .unwrap();
        world.spawn({ component: Atmosphere, data: {} }).unwrap();
        world.spawn({ component: Skylight, data: { intensity: 1.0 } }).unwrap();
        if (enableFog) {
          world
            .spawn({
              component: Fog,
              data: {
                mode: FogModeValue.exp,
                color: [0.85, 0.45, 0.18],
                density: 0.00075,
                heightFalloff: 0.008,
                maxOpacity: 0.95,
                skyOpacity: 1.0,
              },
            })
            .unwrap();
        }

        // Camera slightly above ocean looking straight toward horizon (y = 80 is horizon line).
        const eye: [number, number, number] = [0, 18, 40];
        const target: [number, number, number] = [0, 18, -500];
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
                ...perspective({ fov: Math.PI / 3.5, aspect: W / H, near: 0.5, far: 60000 }),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_ACES_FILMIC,
              },
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();

        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.2, renderPath }).unwrap();
        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.5, renderPath }).unwrap();
        host
          .renderWorld(world, {
            width: W,
            height: H,
            elapsedSeconds: 0.8,
            renderPath,
            readbackTicketId: 301,
            hdrReadbackTicketId: 302,
          })
          .unwrap();
        const ldr = (await host.readbackTicket(301)).unwrap().pixels;
        const hdr = (await host.readbackTicket(302)).unwrap().pixels;

        // With eye.y = 18 looking level, horizon is at y = 80.
        // Sky just above horizon: y in [74, 78]; far Water_FarMesh just below horizon: y in [82, 86];
        // near ocean: y in [136, 152].
        const skyHorizon = meanRgb8(ldr, W, 64, 74, 192, 78);
        const farOcean = meanRgb8(ldr, W, 64, 82, 192, 86);
        const nearOcean = meanRgb8(ldr, W, 64, 136, 192, 152);
        const hdrFar = decodeHdrMeanRgb(hdr, W, 64, 82, 192, 86);
        const hdrSky = decodeHdrMeanRgb(hdr, W, 64, 74, 192, 78);
        return { skyHorizon, farOcean, nearOcean, hdrFar, hdrSky };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const fwdFog = await renderOceanHorizon('forward', true);
    const defFog = await renderOceanHorizon('deferred', true);
    const defNoFog = await renderOceanHorizon('deferred', false);

    for (const sample of [fwdFog, defFog, defNoFog]) {
      expect(sample.hdrFar.nonFinite).toBe(0);
      expect(sample.hdrSky.nonFinite).toBe(0);
    }

    // 1. Both Forward and Deferred far ocean (Water_FarMesh) must seamlessly match the foggy
    //    aerial-scattered horizon sky (no dark unfogged band at the horizon!).
    for (const [label, res] of [
      ['forward', fwdFog],
      ['deferred', defFog],
    ] as const) {
      const horizonGapR = Math.abs(res.farOcean.r - res.skyHorizon.r);
      const horizonGapG = Math.abs(res.farOcean.g - res.skyHorizon.g);
      const horizonGapB = Math.abs(res.farOcean.b - res.skyHorizon.b);
      expect(horizonGapR, `${label} horizon R gap: ${JSON.stringify(res)}`).toBeLessThan(28);
      expect(horizonGapG, `${label} horizon G gap: ${JSON.stringify(res)}`).toBeLessThan(28);
      expect(horizonGapB, `${label} horizon B gap: ${JSON.stringify(res)}`).toBeLessThan(28);

      // Far ocean must be strongly warmed/hazed by fog + aerial perspective relative to near ocean.
      expect(res.farOcean.r - res.nearOcean.r, `${label} far vs near fog R`).toBeGreaterThan(25);
    }

    // 2. Deferred far ocean with fog must shift significantly warmer than Deferred without fog
    //    (proves Deferred SLW actually receives fullscreen ExponentialHeightFog!).
    expect(defFog.farOcean.r - defNoFog.farOcean.r).toBeGreaterThan(18);

    // 3. Forward and Deferred far-ocean horizons must agree closely (unified post-SLW path!).
    expect(Math.abs(fwdFog.farOcean.r - defFog.farOcean.r)).toBeLessThan(18);
    expect(Math.abs(fwdFog.farOcean.g - defFog.farOcean.g)).toBeLessThan(18);
    expect(Math.abs(fwdFog.farOcean.b - defFog.farOcean.b)).toBeLessThan(18);
  });

  it('does not double-fog shallow submerged seabed behind above-water SLW in Forward or Deferred', {
    timeout: 180_000,
  }, async () => {
    const W = 192;
    const H = 128;

    const measureShallowVsDry = async (renderPath: 'forward' | 'deferred') => {
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        // Crystal-clear shallow lake covering x in [-20, 0], dry ground covering x in [0, 20].
        const pkgId = definePackageId(
          '01900000-0000-7000-8000-00000000c999',
          `shallow-${renderPath}`,
        );
        const matGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/lake'));
        const farGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/far'));
        const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
        const clearOverrides = {
          absorptionDistanceM: [200, 200, 200] as const,
          absorptionScale: 0.01,
          scatteringScalePerM: 0.0001,
          scatteringColor: [0.0, 0.0, 0.0] as const,
          waterRoughness: 0.02,
          nearNormalStrength: 0.0,
          distantNormalStrength: 0.0,
          distantNormalStrengthB: 0.0,
          enableOceanFoam: 0.0,
          foamOpacity: 0.0,
          causticsMaxIntensity: 0.0,
        };
        const { guidOf } = await publishStage2WaterPack(
          assets,
          pkgId,
          {
            'water/zone': {
              kind: 'water-zone',
              extentM: { spanXM: 80, spanZM: 80 },
              tileSizeM: 8,
              tessellationFactor: 4,
              lodScale: 1,
              farMaterialGuid: farGuid,
              waterInfo: {
                resolution: { widthPx: 128, heightPx: 128 },
                format: 'rgba16f',
                blurRadius: 0,
                localTessellation: false,
              },
            },
            'water/body': {
              kind: 'water-body',
              type: 'lake',
              zoneGuid,
              baseHeightM: 0,
              overlapPriority: 0,
              spline: {
                closed: true,
                points: [
                  mkPt(0, -24, -24, 1.0),
                  mkPt(1, 0, -24, 1.0),
                  mkPt(2, 0, 24, 1.0),
                  mkPt(3, -24, 24, 1.0),
                ],
              },
              surfaceMaterialGuid: matGuid,
              flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'none', enabled: false },
              queryFootprint: [
                [-24, -24],
                [0, -24],
                [0, 24],
                [-24, 24],
              ],
              fixedWaterDepthM: 0.4,
            },
          },
          [
            { guid: matGuid, asset: toRuntimeSlwMaterialAsset('lake', clearOverrides) },
            { guid: farGuid, asset: toRuntimeSlwMaterialAsset('far-mesh', clearOverrides) },
          ],
        );

        // Identical blue unlit-like matte slab on BOTH sides: submerged left (y = -0.35), dry right (y = 0.02).
        const slabMesh = assets.create(createBoxGeometry(20, 0.2, 40).unwrap()).unwrap();
        const slabMat = assets
          .create(
            Materials.standard({
              baseColor: [0.05, 0.25, 0.9, 1],
              emissive: [0.05, 0.25, 0.9],
              emissiveIntensity: 1.0,
              roughness: 0.95,
            }),
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [-10.5, -0.35, 0] } },
            { component: MeshFilter, data: { assetHandle: slabMesh } },
            { component: MeshRenderer, data: { materials: [slabMat] } },
            { component: WaterTerrainProvider, data: {} },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [10.5, 0.02, 0] } },
            { component: MeshFilter, data: { assetHandle: slabMesh } },
            { component: MeshRenderer, data: { materials: [slabMat] } },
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
              data: { body: runtimeAssetReference(assets, guidOf('water/body')) },
            },
          )
          .unwrap();
        // Strong red height fog (T ~ 0.45 at 20 m): double-fogging would drop blue to T^2 (~0.20)
        // and nearly double red inscatter on the submerged left side vs the dry right side!
        world
          .spawn({
            component: Fog,
            data: {
              mode: FogModeValue.exp,
              color: [1.0, 0.0, 0.0],
              density: 0.04,
              heightFalloff: 0.0,
              maxOpacity: 1.0,
              skyOpacity: 1.0,
            },
          })
          .unwrap();

        const eye: [number, number, number] = [0, 12, 16];
        const target: [number, number, number] = [0, 0, -4];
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
                ...perspective({ fov: Math.PI / 3, aspect: W / H, near: 0.25, far: 400 }),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();

        host.renderWorld(world, { width: W, height: H, elapsedSeconds: 0.1, renderPath }).unwrap();
        host
          .renderWorld(world, {
            width: W,
            height: H,
            elapsedSeconds: 0.2,
            renderPath,
            hdrReadbackTicketId: 401,
          })
          .unwrap();
        const hdr = (await host.readbackTicket(401)).unwrap().pixels;
        // Left half = shallow submerged slab, Right half = dry slab at same distance.
        const submerged = decodeHdrMeanRgb(hdr, W, 32, 56, 72, 88);
        const dry = decodeHdrMeanRgb(hdr, W, 120, 56, 160, 88);
        return { submerged, dry };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    for (const renderPath of ['forward', 'deferred'] as const) {
      const { submerged, dry } = await measureShallowVsDry(renderPath);
      expect(submerged.nonFinite).toBe(0);
      expect(dry.nonFinite).toBe(0);
      // Confirm fog is actually active on the dry slab (red inscatter > 0.35).
      expect(dry.r, `${renderPath} dry fog active`).toBeGreaterThan(0.35);
      // If submerged seabed were double-fogged:
      //   dry.r ~= (1 - T)*1.0 ~= 0.61, double-fogged submerged.r ~= (1 - T^2)*1.0 ~= 0.77 (+0.15!)
      //   dry.b ~= T * 0.9 ~= 0.36, double-fogged submerged.b ~= 0.10 (ratio ~0.27!)
      // With pre-fog opaque snapshot, submerged red matches single-fogged dry slab within 0.05,
      // and submerged blue preserves ~0.68x (accounting for water Fresnel exit transmittance and
      // default colorScaleBehindWater attenuation, well above double-fogged ~0.27x).
      expect(
        Math.abs(submerged.r - dry.r),
        `${renderPath} submerged vs dry red (double-fog check): ${JSON.stringify({ submerged, dry })}`,
      ).toBeLessThan(0.05);
      expect(
        submerged.b / Math.max(dry.b, 1e-4),
        `${renderPath} submerged/dry blue ratio (double-fog check): ${JSON.stringify({ submerged, dry })}`,
      ).toBeGreaterThan(0.6);
    }
  });

  it('preserves warm solar RGB hue in inline apply_transparent_aerial (pvt-expr.wgsl)', () => {
    const wgsl = kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial');
    expect(wgsl).toContain('let sky_irradiance = light_col;');
    expect(wgsl).not.toContain('light_col.r == light_col.g');
  });
});
