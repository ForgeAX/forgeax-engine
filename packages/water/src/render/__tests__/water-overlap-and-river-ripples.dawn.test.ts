import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type { TerrainAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { WaterBodyInstance, type WaterPackSourceEntry, WaterZoneInstance } from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function writeRgbaPng(filePath: string, width: number, height: number, rgba: Uint8Array): void {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++)
      c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  }
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  writeFileSync(filePath, png);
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

function sampleBoxStats(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const lumas: number[] = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      const pr = pixels[o] ?? 0;
      const pg = pixels[o + 1] ?? 0;
      const pb = pixels[o + 2] ?? 0;
      r += pr;
      g += pg;
      b += pb;
      lumas.push(0.2126 * pr + 0.7152 * pg + 0.0722 * pb);
      n++;
    }
  }
  const meanLuma = lumas.reduce((a, v) => a + v, 0) / Math.max(1, n);
  const variance = lumas.reduce((a, v) => a + (v - meanLuma) * (v - meanLuma), 0) / Math.max(1, n);
  return {
    r: r / Math.max(1, n),
    g: g / Math.max(1, n),
    b: b / Math.max(1, n),
    lumaStd: Math.sqrt(variance),
  };
}

function mkPt(
  inputKey: number,
  x: number,
  z: number,
  widthM = 8,
  tangent: readonly [number, number, number] = [0, 0, 0],
) {
  return {
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: tangent,
    leaveTangentM: tangent,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM,
    depthM: 1.5,
    velocityMPerSec: 1.2,
    audioIntensity: 0,
  };
}

async function renderWatershedScene(options: {
  readonly oceanOverlapPriority: number;
  readonly includeLakeAndRiver: boolean;
  readonly captureFileName?: string;
}) {
  const width = 256;
  const height = 256;
  const kernel = await createOwnedHeadlessKernel();
  const host = createWaterKernelHost(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = createWaterAssetRegistry();
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });

  try {
    const pkgId = definePackageId('01900000-0000-7000-8000-00000000bb11', 'water-overlap-gpu');
    const oceanMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
    const lakeMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/lake'));
    const riverMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/river'));
    const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));

    const oceanMat = toRuntimeSlwMaterialAsset('ocean', {
      absorptionDistanceM: absorptionPerMToDistanceM([2.4, 1.4, 0.2]),
      absorptionScale: 1.0,
      scatteringScalePerM: 0.04,
      scatteringColor: [0.125, 0.375, 1.0],
      enableWaves: 0.0,
      enableOceanFoam: 0.0,
      foamOpacity: 0.0,
    });
    const lakeMat = toRuntimeSlwMaterialAsset('lake', {
      absorptionDistanceM: absorptionPerMToDistanceM([1.8, 0.03, 1.1]),
      absorptionScale: 1.0,
      scatteringScalePerM: 0.14,
      scatteringColor: [0.125, 1.0, 0.25],
      enableWaves: 0.0,
      foamOpacity: 0.0,
    });
    const riverMat = toRuntimeSlwMaterialAsset('river', {
      absorptionDistanceM: absorptionPerMToDistanceM([0.55, 0.16, 0.07]),
      absorptionScale: 1.0,
      scatteringScalePerM: 0.09,
      scatteringColor: [0.22, 0.78, 1.0],
      enableWaves: 0.0,
      foamOpacity: 0.0,
      waterRoughness: 0.14,
      riverNormalFlatness: 0.0,
      riverFoamScaleM: 3.0,
      nearNormalStrength: 1.5,
      nearWaterScaleM: 3.2,
      waterDistantNormalOffsetM: 120.0,
      waterDistantNormalLengthM: 120.0,
      distantNormalStrength: 0.85,
      distantWaterScaleM: 6.4,
    });

    const packSource: Record<string, WaterPackSourceEntry> = {
      'water/zone': {
        kind: 'water-zone',
        extentM: { spanXM: 120, spanZM: 120 },
        tileSizeM: 4,
        tessellationFactor: 5,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 256, heightPx: 256 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      },
      'water/ocean': {
        kind: 'water-body',
        type: 'ocean',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: options.oceanOverlapPriority,
        spline: {
          closed: true,
          points: [mkPt(0, 50, 50), mkPt(1, 54, 50), mkPt(2, 54, 54), mkPt(3, 50, 54)],
        },
        surfaceMaterialGuid: oceanMatGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [50, 50],
          [54, 50],
          [54, 54],
          [50, 54],
        ],
        oceanExtentM: [120, 120],
        channelDepthM: 1.5,
        maxWaveHeightOffsetM: 0.05,
        fixedWaterDepthM: 1.2,
      },
    };

    if (options.includeLakeAndRiver) {
      packSource['water/lake'] = {
        kind: 'water-body',
        type: 'lake',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        channelDepthM: 1.5,
        maxWaveHeightOffsetM: 0.1,
        spline: {
          closed: true,
          interpolationVersion: 'water-spline/2',
          points: [mkPt(0, -14, -10), mkPt(1, 0, -10), mkPt(2, 0, 10), mkPt(3, -14, 10)],
        },
        surfaceMaterialGuid: lakeMatGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [-14, -10],
          [0, -10],
          [0, 10],
          [-14, 10],
        ],
        fixedWaterDepthM: 1.2,
      };
      packSource['water/river'] = {
        kind: 'water-body',
        type: 'river',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 1,
        channelDepthM: 1.5,
        maxWaveHeightOffsetM: 0.05,
        spline: {
          closed: false,
          interpolationVersion: 'water-spline/2',
          points: [mkPt(0, 6, -24, 10, [0, 0, 10]), mkPt(1, 6, 24, 10, [0, 0, 10])],
        },
        surfaceMaterialGuid: riverMatGuid,
        riverToLakeTransitionMaterialGuid: riverMatGuid,
        riverToOceanTransitionMaterialGuid: riverMatGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [1, -24],
          [11, -24],
          [11, 24],
          [1, 24],
        ],
        fixedWaterDepthM: 1.2,
      };
    }

    const { guidOf } = await publishStage2WaterPack(assets, pkgId, packSource, [
      { guid: oceanMatGuid, asset: oceanMat },
      { guid: lakeMatGuid, asset: lakeMat },
      { guid: riverMatGuid, asset: riverMat },
    ]);

    const cols = 16;
    const rows = 16;
    const sandTex = assets.create(makeUniformTexture(16, [235, 225, 200]) as never).unwrap();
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
    const terrainHandle = assets
      .create({
        kind: 'terrain',
        columns: cols,
        rows,
        spacing: 6,
        subsectionVertices: cols,
        heights: new Float32Array(cols * rows).fill(-1.2),
        weights: new Float32Array(cols * rows).fill(1),
        layers: [{ material: sandMat, blend: 'weight', period: 4 }],
        materialEncoding: { kind: 'weights' },
        heightRange: [-2, 1],
        sections: [],
        grids: [],
      } as unknown as TerrainAsset)
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [-45, 0, -45] } },
        { component: Terrain, data: { asset: terrainHandle } },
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

    if (options.includeLakeAndRiver) {
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: WaterBodyInstance,
            data: { body: runtimeAssetReference(assets, guidOf('water/lake')) },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: WaterBodyInstance,
            data: { body: runtimeAssetReference(assets, guidOf('water/river')) },
          },
        )
        .unwrap();
    }

    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0.05, -0.58, 0.81]),
          color: new Float32Array([1, 0.98, 0.94]),
          intensity: 3.5,
          castShadow: false,
        },
      })
      .unwrap();
    world
      .spawn({
        component: Skylight,
        data: { color: new Float32Array([0.45, 0.62, 0.85]), intensity: 0.65 },
      })
      .unwrap();

    const eye: [number, number, number] = [0, 26, 22];
    const target: [number, number, number] = [0, 0, 0];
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
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 300 }),
            clearColor: new Float32Array([0.1, 0.15, 0.25, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    host.renderWorld(world, { width, height, elapsedSeconds: 0.3 }).unwrap();
    host.renderWorld(world, { width, height, elapsedSeconds: 0.6 }).unwrap();
    host
      .renderWorld(world, {
        width,
        height,
        elapsedSeconds: 1.2,
        readbackTicketId: 6101,
      })
      .unwrap();
    const rb = (await host.readbackTicket(6101)).unwrap();

    const captureDir = process.env.FORGEAX_WATER_VISUAL_CAPTURE_DIR;
    if (captureDir && options.captureFileName) {
      mkdirSync(captureDir, { recursive: true });
      writeRgbaPng(join(captureDir, options.captureFileName), width, height, rb.pixels);
    }

    return {
      lake: sampleBoxStats(rb.pixels, width, 65, 120, 110, 165),
      river: sampleBoxStats(rb.pixels, width, 142, 115, 178, 175),
      ocean: sampleBoxStats(rb.pixels, width, 216, 120, 248, 165),
    };
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

describe('Water multi-body overlap clipping and river capillary ripples (Dawn Metal GPU)', () => {
  it('cuts out lower-priority ocean beneath lake & river and renders non-white rippled river water', async () => {
    const fixed = await renderWatershedScene({
      oceanOverlapPriority: -1,
      includeLakeAndRiver: true,
      captureFileName: 'water-after-fixed.png',
    });

    const oceanOverLake = await renderWatershedScene({
      oceanOverlapPriority: 5,
      includeLakeAndRiver: true,
    });
    const oceanCoversAll = await renderWatershedScene({
      oceanOverlapPriority: 5,
      includeLakeAndRiver: false,
      captureFileName: 'water-before-ocean-dominates.png',
    });

    expect(fixed.river.r).toBeLessThan(215);
    expect(fixed.river.g).toBeLessThan(225);
    expect(fixed.river.lumaStd).toBeGreaterThan(2.5);

    expect(fixed.lake.g - fixed.ocean.g).toBeGreaterThan(25);
    expect(fixed.river.g - fixed.ocean.g).toBeGreaterThan(25);
    expect(fixed.lake.g - oceanOverLake.lake.g).toBeGreaterThan(25);
    expect(fixed.lake.g - oceanCoversAll.lake.g).toBeGreaterThan(25);
    expect(fixed.river.g - oceanCoversAll.river.g).toBeGreaterThan(25);
  });
});
