// Dawn Metal GPU regression test verifying:
// 1. Multi-body water overlap clipping (ocean + lake + river): higher-priority lake & river cut out
//    lower-priority ocean so distinct optical properties remain clean with zero ocean bleed.
// 2. River surface rendering (wpoWaveScale = 0 / waterWaves: false): renders normal blue-green
//    water (no CW-winding Fresnel whiteout) while keeping flow-advected capillary normal ripples.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import {
  propagateTransforms,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type {
  MaterialAsset,
  TerrainAsset,
  TextureAsset,
  WaterBodyAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { buildWaterBodyGeometry } from '../../body-geometry';
import { buildWaterMaterialFamily, cookWaterAsset } from '../../index';
import { createWaterKernelHost } from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function writeRgbaPng(filePath: string, width: number, height: number, rgba: Uint8Array): void {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++)
      c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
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
    // Distinct optical colors so any ocean overlap bleed into lake/river is immediately measurable:
    // - Ocean: deep dark navy (strong red & green absorption)
    // - Lake: bright emerald-teal (high red absorption, low green absorption)
    // - River: clear shallow turquoise with waterWaves: false (wpoWaveScale = 0) and capillary ripples
    const oceanFamily = buildWaterMaterialFamily(pkgId, 'material/ocean', {
      absorptionPerM: [2.4, 1.4, 0.2],
      scatteringPerM: [0.005, 0.015, 0.04],
      foamAmount: 0,
      surfaceCrestFoamAmount: 0,
    });
    const lakeFamily = buildWaterMaterialFamily(pkgId, 'material/lake', {
      absorptionPerM: [1.8, 0.08, 0.9],
      scatteringPerM: [0.01, 0.08, 0.02],
      foamAmount: 0,
      surfaceCrestFoamAmount: 0,
    });
    const riverFamily = buildWaterMaterialFamily(pkgId, 'material/river', {
      absorptionPerM: [0.55, 0.16, 0.07],
      scatteringPerM: [0.02, 0.07, 0.09],
      foamAmount: 0,
      surfaceCrestFoamAmount: 0,
    });

    const oceanRaw = oceanFamily.outputs['material/ocean/ocean'];
    const lakeRaw = lakeFamily.outputs['material/lake/lake'];
    const riverRaw = riverFamily.outputs['material/river/river'];
    if (!oceanRaw || !lakeRaw || !riverRaw)
      throw new Error('missing water family material outputs');

    publishRuntimeAssets(assets, [
      {
        guid: oceanFamily.guids.ocean,
        asset: {
          kind: 'material',
          passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
          parameters: oceanRaw.parameters,
          values: oceanRaw.values,
        } as unknown as MaterialAsset,
      },
      {
        guid: lakeFamily.guids.lake,
        asset: {
          kind: 'material',
          passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
          parameters: lakeRaw.parameters,
          values: lakeRaw.values,
        } as unknown as MaterialAsset,
      },
      {
        guid: riverFamily.guids.river,
        asset: {
          kind: 'material',
          passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
          parameters: riverRaw.parameters,
          values: {
            ...riverRaw.values,
            WPOWaveScale: 0,
            normalStrength: 0.85,
            normalTilingM: 3.2,
          },
        } as unknown as MaterialAsset,
      },
    ]);
    (await assets.load(oceanFamily.guids.ocean, 'material')).unwrap();
    (await assets.load(lakeFamily.guids.lake, 'material')).unwrap();
    (await assets.load(riverFamily.guids.river, 'material')).unwrap();

    // Bright sand seabed at y = -1.2m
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

    const zoneGuid = '019a0000-0000-7000-8000-00000000cc01';
    const zoneAsset: WaterZoneAsset = {
      kind: 'water-zone',
      extentM: { spanXM: 120, spanZM: 120 },
      tileSizeM: 16,
      tessellationFactor: 8,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 256, heightPx: 256 },
        format: 'rgba16f',
        blurRadius: 0,
        localTessellation: false,
      },
    };
    const zoneHandle = assets.create(zoneAsset as never).unwrap();

    const oceanAsset: WaterBodyAsset = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid,
      baseHeightM: 0,
      overlapPriority: options.oceanOverlapPriority,
      maxWaveHeightM: 0,
      spline: {
        closed: true,
        points: [mkPt(0, -1, -1), mkPt(1, 1, -1), mkPt(2, 1, 1), mkPt(3, -1, 1)],
        interpolationVersion: 'water-spline/2',
      },
      surfaceMaterialGuid: oceanFamily.guids.ocean,
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
      queryFootprint: [
        [-60, -60],
        [60, -60],
        [60, 60],
        [-60, 60],
      ],
      oceanExtentM: [120, 120],
      oceanCenterM: [0, 0],
      fixedWaterDepthM: 1.2,
    };
    const oceanHandle = assets.create(oceanAsset as never).unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [-45, 0, -45] } },
        { component: Terrain, data: { asset: terrainHandle } },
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
        { component: WaterBodyInstance, data: { body: oceanHandle } },
      )
      .unwrap();

    if (options.includeLakeAndRiver) {
      const lakeMeshGuid = '019a0000-0000-7000-8000-00000000cc02';
      const riverMeshGuid = '019a0000-0000-7000-8000-00000000cc03';

      const lakeCooked = cookWaterAsset({
        kind: 'water-body',
        type: 'lake',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        maxWaveHeightM: 0.1,
        spline: {
          closed: true,
          points: [mkPt(0, -14, -10), mkPt(1, 0, -10), mkPt(2, 0, 10), mkPt(3, -14, 10)],
          interpolationVersion: 'water-spline/2',
        },
        surfaceMaterialGuid: lakeFamily.guids.lake,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [-14, -10],
          [0, -10],
          [0, 10],
          [-14, 10],
        ],
        fixedWaterDepthM: 1.2,
      }).unwrap();
      const lakeGeo = buildWaterBodyGeometry(lakeCooked).unwrap();
      if (!lakeGeo.visibleMesh) throw new Error('missing lake visibleMesh');
      bindReceivedAsset(assets, assets.create(lakeGeo.visibleMesh).unwrap(), lakeMeshGuid, 'mesh');
      const lakeHandle = assets
        .create({ ...lakeCooked, visibleMeshGuid: lakeMeshGuid } as never)
        .unwrap();

      const riverCooked = cookWaterAsset({
        kind: 'water-body',
        type: 'river',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        maxWaveHeightM: 0,
        spline: {
          closed: false,
          points: [mkPt(0, 6, -24, 10, [0, 0, 10]), mkPt(1, 6, 24, 10, [0, 0, 10])],
          interpolationVersion: 'water-spline/2',
        },
        surfaceMaterialGuid: riverFamily.guids.river,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [1, -24],
          [11, -24],
          [11, 24],
          [1, 24],
        ],
        fixedWaterDepthM: 1.2,
      }).unwrap();
      const riverGeo = buildWaterBodyGeometry(riverCooked).unwrap();
      const seg = riverGeo.riverSegments[0]?.visibleMesh;
      if (!seg) throw new Error('missing river segment visibleMesh');
      bindReceivedAsset(assets, assets.create(seg).unwrap(), riverMeshGuid, 'mesh');
      const riverHandle = assets
        .create({ ...riverCooked, riverSegmentMeshGuids: [riverMeshGuid] } as never)
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterBodyInstance, data: { body: lakeHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterBodyInstance, data: { body: riverHandle } },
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

    // Angled top-down view covering ocean (far left & far right), lake (x in [-14, 0]), river (x in [1, 11])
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

    // Warm up 1 frame, then capture at t=1.2s so flow-advected capillary ripples are active.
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

    // Regions in 256x256 image:
    // - Lake sits left-of-center (x ~ 60..115, y ~ 115..170)
    // - River sits right-of-center (x ~ 138..180, y ~ 105..185)
    // - Ocean sits on the far right/left margins (x ~ 205..245, y ~ 115..170)
    return {
      lake: sampleBoxStats(rb.pixels, width, 65, 120, 110, 165),
      river: sampleBoxStats(rb.pixels, width, 142, 115, 178, 175),
      ocean: sampleBoxStats(rb.pixels, width, 210, 120, 245, 165),
    };
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

describe('Water multi-body overlap clipping and river capillary ripples (Dawn Metal GPU)', () => {
  it('cuts out lower-priority ocean beneath lake & river and renders non-white rippled river water', async () => {
    // Default priority (ocean=0, lake=0 -> rank 2, river=0 -> rank 3): lake & river cleanly cut out ocean.
    const fixed = await renderWatershedScene({
      oceanOverlapPriority: 0,
      includeLakeAndRiver: true,
      captureFileName: 'water-after-fixed.png',
    });

    // Control with ocean given higher priority (ocean=5 > lake=0, river=0): simulates ocean covering lake & river.
    const oceanCoversAll = await renderWatershedScene({
      oceanOverlapPriority: 5,
      includeLakeAndRiver: true,
      captureFileName: 'water-before-ocean-dominates.png',
    });

    // 1. River must NOT be blown-out flat white (Bug 2 Fresnel whiteout had RGB ~ 245..255).
    expect(fixed.river.r).toBeLessThan(215);
    expect(fixed.river.g).toBeLessThan(225);
    // River keeps active capillary normal ripple luminance variation even with WPOWaveScale = 0.
    expect(fixed.river.lumaStd).toBeGreaterThan(2.5);

    // 2. With automatic overlap clipping, lake (emerald-green) and river (turquoise) remain distinctly
    //    brighter/greener than the dark-navy ocean, whereas when ocean has higher priority it covers both.
    expect(fixed.lake.g - fixed.ocean.g).toBeGreaterThan(25);
    expect(fixed.river.g - fixed.ocean.g).toBeGreaterThan(25);
    expect(fixed.lake.g - oceanCoversAll.lake.g).toBeGreaterThan(25);
    expect(fixed.river.g - oceanCoversAll.river.g).toBeGreaterThan(25);
  });
});
