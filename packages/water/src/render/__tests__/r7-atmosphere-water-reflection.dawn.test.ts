// Round 7 Atmosphere × Water GPU regression suite on Dawn Metal GPU:
//   1. SkyView LUT & horizon continuity (zero black band across sky-to-ocean transition)
//   2. Real-time SkyLight 128x128 cubemap captures VolumetricCloudLayer and water reflects clouds
//   3. Mid/far ocean surface maintains non-flat rotated anti-tiled wave normals
//   4. PlanarReflection capture excludes coplanar SLW lake water (zero diagonal self-reflection)

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { definePackageId } from '@forgeax/engine-pack/source';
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
  VolumetricCloudLayer,
} from '@forgeax/engine-render';
import {
  PLANAR_DEPTH_PREFILTER_WGSL,
  PLANAR_MIP_DOWNSAMPLE_WGSL,
  packPlanarDepthPrefilterUbo,
} from '@forgeax/engine-render-kernel';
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
  WaterBodyAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { buildWaterMaterialFamily } from '../../index';
import { createWaterKernelHost } from './water-host.fixture';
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

async function createPublishedWaterHandles(
  assets: ReturnType<typeof createWaterAssetRegistry>,
  pkgKey: string,
  bodyType: 'ocean' | 'lake',
) {
  const pkgId = definePackageId('01900000-0000-7000-8000-00000000b777', pkgKey);
  const family = buildWaterMaterialFamily(pkgId, 'material/water', {
    absorptionPerM: [0.35, 0.14, 0.08],
    scatteringPerM: [0.008, 0.02, 0.032],
    roughness: 0.03,
    normalStrength: 0.35,
    distantNormalStrength: 0.32,
    distantNormalTilingM: 90,
    normalFarStartM: 35,
    normalFarRangeM: 120,
    foamAmount: 0,
    surfaceCrestFoamAmount: 0,
  });
  const matKey = bodyType === 'ocean' ? 'material/water/ocean' : 'material/water/lake';
  const matGuid = bodyType === 'ocean' ? family.guids.ocean : family.guids.lake;
  const matRaw = family.outputs[matKey];
  if (matRaw === undefined) throw new Error(`Missing ${matKey} output`);
  publishRuntimeAssets(assets, [
    {
      guid: matGuid,
      asset: {
        kind: 'material',
        passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
        parameters: matRaw.parameters,
        values: matRaw.values,
      } as unknown as MaterialAsset,
    },
  ]);
  (await assets.load(matGuid, 'material')).unwrap();

  const zoneAsset: WaterZoneAsset = {
    kind: 'water-zone',
    extentM: { spanXM: 512, spanZM: 512 },
    tileSizeM: 16,
    tessellationFactor: 8,
    lodScale: 1,
    waterInfo: {
      resolution: { widthPx: 256, heightPx: 256 },
      format: 'rgba16f',
      blurRadius: 0,
      localTessellation: true,
    },
    ...(bodyType === 'ocean' ? { farExtentM: { spanXM: 16384, spanZM: 16384 } } : {}),
  };
  const zoneHandle = assets.create(zoneAsset as never).unwrap();

  const halfSpan = bodyType === 'ocean' ? 64 : 60;
  const bodyAsset: WaterBodyAsset = {
    kind: 'water-body',
    type: bodyType,
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0.12,
    spline: {
      closed: true,
      points: [
        mkPt(0, -halfSpan, -halfSpan),
        mkPt(1, halfSpan, -halfSpan),
        mkPt(2, halfSpan, halfSpan),
        mkPt(3, -halfSpan, halfSpan),
      ],
      interpolationVersion: 'water-spline/2',
    },
    surfaceMaterialGuid: matGuid,
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-halfSpan, -halfSpan],
      [halfSpan, -halfSpan],
      [halfSpan, halfSpan],
      [-halfSpan, halfSpan],
    ],
    ...(bodyType === 'ocean' ? { oceanExtentM: [128, 128], oceanCenterM: [0, 0] } : {}),
    fixedWaterDepthM: 18,
  };
  const bodyHandle = assets.create(bodyAsset as never).unwrap();
  return { zoneHandle, bodyHandle };
}

function rowMeanRgb(pixels: Uint8Array, width: number, y: number, x0: number, x1: number) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let x = x0; x <= x1; x++) {
    const o = (y * width + x) * 4;
    r += pixels[o] ?? 0;
    g += pixels[o + 1] ?? 0;
    b += pixels[o + 2] ?? 0;
    n += 1;
  }
  return [r / n, g / n, b / n] as const;
}

function encodeF16(v: number): number {
  const f32 = new Float32Array([v]);
  const u32 = new Uint32Array(f32.buffer)[0] ?? 0;
  const sign = (u32 >>> 16) & 0x8000;
  const exp = ((u32 >>> 23) & 0xff) - 127 + 15;
  const mant = (u32 >>> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | mant;
}

function decodeF16(h: number): number {
  const s = (h & 0x8000) !== 0 ? -1 : 1;
  const e = (h >>> 10) & 0x1f;
  const m = h & 0x03ff;
  if (e === 0) return s * 2 ** -14 * (m / 1024);
  if (e === 31) return m === 0 ? s * Number.POSITIVE_INFINITY : Number.NaN;
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

function readF16Pixel(raw: Uint16Array, x: number, y: number) {
  const base = y * 128 + x * 4;
  return [
    decodeF16(raw[base] ?? 0),
    decodeF16(raw[base + 1] ?? 0),
    decodeF16(raw[base + 2] ?? 0),
    decodeF16(raw[base + 3] ?? 0),
  ] as const;
}

function fillHalfSplitRgba16F(
  width: number,
  height: number,
  topRgba: readonly [number, number, number, number],
  bottomRgba: readonly [number, number, number, number],
): Uint16Array {
  const out = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const src = y < height / 2 ? topRgba : bottomRgba;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      out[o] = encodeF16(src[0]);
      out[o + 1] = encodeF16(src[1]);
      out[o + 2] = encodeF16(src[2]);
      out[o + 3] = encodeF16(src[3]);
    }
  }
  return out;
}

async function verifyPlanarMipDownsampleOnGpu(device: GPUDevice, sampler: GPUSampler) {
  const srcW = 16;
  const srcH = 16;
  const dstW = 8;
  const dstH = 8;
  const srcTex = device.createTexture({
    size: [srcW, srcH],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const dstTex = device.createTexture({
    size: [dstW, dstH],
    format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 256 * dstH,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const srcData = fillHalfSplitRgba16F(
      srcW,
      srcH,
      [0.002, 0.003, 0.003, 0.0],
      [0.25, 0.5, 1.0, 1.0],
    );
    device.queue.writeTexture({ texture: srcTex }, srcData, { bytesPerRow: srcW * 8 }, [
      srcW,
      srcH,
    ]);
    const mipMod = device.createShaderModule({ code: PLANAR_MIP_DOWNSAMPLE_WGSL });
    const mipPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mipMod, entryPoint: 'vs_main' },
      fragment: { module: mipMod, entryPoint: 'fs_main', targets: [{ format: 'rgba16float' }] },
    });
    const mipBg = device.createBindGroup({
      layout: mipPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: srcTex.createView() },
        { binding: 1, resource: sampler },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        { view: dstTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
      ],
    });
    pass.setPipeline(mipPipe);
    pass.setBindGroup(0, mipBg);
    pass.draw(3);
    pass.end();
    enc.copyTextureToBuffer({ texture: dstTex }, { buffer: readback, bytesPerRow: 256 }, [
      dstW,
      dstH,
    ]);
    device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const rawMip = new Uint16Array(readback.getMappedRange().slice(0));
    readback.unmap();

    const top = readF16Pixel(rawMip, 4, 0);
    expect(top[3]).toBeLessThan(1e-3);
    expect(top[0]).toBeLessThan(1e-3);
    expect(top[2]).toBeLessThan(1e-3);
    const edge = readF16Pixel(rawMip, 4, 3);
    if (edge[3] > 0.05) {
      expect(edge[2] / edge[3]).toBeCloseTo(1.0, 1);
      expect(edge[1] / edge[3]).toBeCloseTo(0.5, 1);
    }
    const bottom = readF16Pixel(rawMip, 4, 7);
    expect(bottom[3]).toBeGreaterThan(0.99);
    expect(bottom[2]).toBeCloseTo(1.0, 2);
  } finally {
    srcTex.destroy();
    dstTex.destroy();
    readback.destroy();
  }
}

async function verifyPlanarDepthPrefilterOnGpu(device: GPUDevice, sampler: GPUSampler) {
  const srcW = 16;
  const srcH = 16;
  const preTex = device.createTexture({
    size: [srcW, srcH],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const preDepth = device.createTexture({
    size: [srcW, srcH],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const preOut = device.createTexture({
    size: [srcW, srcH],
    format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const preUboBuf = device.createBuffer({
    size: 28 * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const preRb = device.createBuffer({
    size: 256 * srcH,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const preSrc = fillHalfSplitRgba16F(
      srcW,
      srcH,
      [0.002, 0.003, 0.003, 1.0],
      [0.25, 0.5, 1.0, 1.0],
    );
    device.queue.writeTexture({ texture: preTex }, preSrc, { bytesPerRow: srcW * 8 }, [srcW, srcH]);
    // Mirrored perspective VP: camPos=(0,-5,0), looking along -Z, up=(0,-1,0) so uv.y=0 points below horizon.
    const vp = new Float32Array([-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 0, -1, 0, -5, 0.1, 0]);
    const preUbo = new Float32Array(28);
    packPlanarDepthPrefilterUbo(preUbo, vp, [0, -5, 0], srcW, srcH, {
      planeNormal: [0, 1, 0],
      planeDistance: 0,
      prefilterRoughness: 0.04,
      prefilterRoughnessDistance: 100,
    });
    device.queue.writeBuffer(preUboBuf, 0, preUbo);
    const preMod = device.createShaderModule({ code: PLANAR_DEPTH_PREFILTER_WGSL });
    const prePipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: preMod, entryPoint: 'vs_main' },
      fragment: { module: preMod, entryPoint: 'fs_main', targets: [{ format: 'rgba16float' }] },
    });
    const preBg = device.createBindGroup({
      layout: prePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: preTex.createView() },
        { binding: 1, resource: preDepth.createView() },
        { binding: 2, resource: sampler },
        { binding: 3, resource: { buffer: preUboBuf } },
      ],
    });
    const enc = device.createCommandEncoder();
    enc
      .beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: preDepth.createView(),
          depthClearValue: 0.0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      })
      .end();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        { view: preOut.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
      ],
    });
    pass.setPipeline(prePipe);
    pass.setBindGroup(0, preBg);
    pass.draw(3);
    pass.end();
    enc.copyTextureToBuffer({ texture: preOut }, { buffer: preRb, bytesPerRow: 256 }, [srcW, srcH]);
    device.queue.submit([enc.finish()]);
    await preRb.mapAsync(GPUMapMode.READ);
    const rawPre = new Uint16Array(preRb.getMappedRange().slice(0));
    preRb.unmap();
    expect(readF16Pixel(rawPre, 8, 2)[3]).toBe(0);
    expect(readF16Pixel(rawPre, 8, 2)[2]).toBe(0);
    expect(readF16Pixel(rawPre, 8, 12)[3]).toBeGreaterThan(0.99);
    expect(readF16Pixel(rawPre, 8, 12)[2]).toBeCloseTo(1.0, 2);
  } finally {
    preTex.destroy();
    preDepth.destroy();
    preOut.destroy();
    preUboBuf.destroy();
    preRb.destroy();
  }
}

describe('Round 7 Atmosphere × Water GPU gates (Dawn Metal)', () => {
  it('eliminates horizon black band, reflects VolumetricCloudLayer via real-time SkyLight cubemap, and preserves mid/far ocean wave normals', {
    timeout: 180_000,
  }, async () => {
    const W = 256;
    const H = 160;
    const renderOceanCase = async (withClouds: boolean) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(
          assets,
          withClouds ? 'r7-ocean-clouds' : 'r7-ocean-clear',
          'ocean',
        );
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
        world.spawn({ component: Skylight, data: { intensity: 1.0 } }).unwrap();
        if (withClouds) {
          world
            .spawn({
              component: VolumetricCloudLayer,
              data: {
                enabled: true,
                bottomMeters: 1200,
                thicknessMeters: 2400,
                coverageBias: 0.45,
                extinctionOverridePerMeter: 0.015,
              } as never,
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

        // Render 2 frames so water & cloud IBL capture settle cleanly.
        host.renderWorld(world, { width: W, height: H }).unwrap();
        host.renderWorld(world, { width: W, height: H, readbackTicketId: 101 }).unwrap();
        const pixels = (await host.readbackTicket(101)).unwrap().pixels;
        const cloudActive = host.getSubsystemsStatus().volumetricCloud.active;
        return { pixels, cloudActive };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const clear = await renderOceanCase(false);
    const cloudy = await renderOceanCase(true);
    expect(clear.cloudActive).toBe(false);
    expect(cloudy.cloudActive).toBe(true);

    // 1. Sky-to-ocean horizon band (rows 55..88 around geometric horizon y=80):
    //    no row may collapse into a black/near-black dark stripe (previously fell to 0..10).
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

    // 2. Ocean water strip (y=96..148) must visibly reflect the VolumetricCloudLayer captured
    //    into the physical SkyLight cubemap.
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
    // Bright neutral clouds reduce the pure-blue sky saturation reflected on the ocean.
    expect(cloudyWaterB / Math.max(cloudyWaterR, 1)).toBeLessThan(
      clearWaterB / Math.max(clearWaterR, 1),
    );

    // 3. Mid/far ocean row (y=108) must preserve non-flat rotated anti-tiled wave normal detail.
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
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    try {
      const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(
        assets,
        'r7-planar-self-excl',
        'ocean',
      );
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

      // Dark seabed beneath the lake so Fresnel reflection of the crimson wall dominates.
      const bedMesh = assets.create(createBoxGeometry(140, 1, 140).unwrap()).unwrap();
      const bedMat = assets
        .create(Materials.standard({ baseColor: [0.02, 0.03, 0.04, 1], roughness: 0.95 }))
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, -12, 0] } },
          { component: MeshFilter, data: { assetHandle: bedMesh } },
          { component: MeshRenderer, data: { materials: [bedMat] } },
        )
        .unwrap();

      // Wide bright crimson wall spanning behind the water so its planar reflection covers both
      // left and right halves cleanly without any diagonal water self-reflection occlusion.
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
          data: { direction: [0.3, -0.7, -0.6], color: [1, 1, 1], intensity: 6, castShadow: false },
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

      host.renderWorld(world, { width: W, height: H }).unwrap();
      host.renderWorld(world, { width: W, height: H }).unwrap();
      host.renderWorld(world, { width: W, height: H, readbackTicketId: 202 }).unwrap();
      const pixels = (await host.readbackTicket(202)).unwrap().pixels;

      // Inspect reflected crimson wall across left and right quadrants of the lake (rows 96..132).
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
      // Symmetry proves no diagonal water-triangle self-capture cuts across one half of the lake.
      expect(Math.abs(leftRed - rightRed)).toBeLessThan(Math.max(leftRed, rightRed) * 0.35);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('PlanarReflection: masks below-horizon mirrored rays to alpha=0, uses alpha-weighted mip downsample, and keeps far ocean sky-blue', {
    timeout: 180_000,
  }, async () => {
    // 1 & 2. Direct GPU verification of PLANAR_MIP_DOWNSAMPLE_WGSL and PLANAR_DEPTH_PREFILTER_WGSL.
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter === null) throw new Error('Dawn adapter unavailable');
    const device = await adapter.requestDevice();
    try {
      const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
      await verifyPlanarMipDownsampleOnGpu(device, sampler);
      await verifyPlanarDepthPrefilterOnGpu(device, sampler);
    } finally {
      device.destroy();
    }

    // 3. End-to-end grazing far-ocean scene with Atmosphere + PlanarReflection (distortion: 2.8,
    //    generateMipmaps: true): far ocean must NOT darken to muddy grey-brown vs non-planar sky IBL.
    const W = 192;
    const H = 128;
    const renderFarOcean = async (withPlanar: boolean) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const { zoneHandle, bodyHandle } = await createPublishedWaterHandles(
          assets,
          withPlanar ? 'r7-far-planar-on' : 'r7-far-planar-off',
          'ocean',
        );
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
              direction: [0.35, -0.55, -0.75],
              color: [1.0, 0.96, 0.9],
              intensity: 10,
              castShadow: false,
            },
          })
          .unwrap();
        world.spawn({ component: Atmosphere, data: {} }).unwrap();
        world.spawn({ component: Skylight, data: { intensity: 1.0 } }).unwrap();
        const eye: [number, number, number] = [0, 14, 40];
        const target: [number, number, number] = [0, 10, -240];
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
                ...perspective({ fov: Math.PI / 3.5, aspect: W / H, near: 0.25, far: 3200 }),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_ACES_FILMIC,
              },
            },
          )
          .unwrap();
        if (withPlanar) {
          world
            .addComponent(cam, {
              component: PlanarReflection,
              data: {
                normal: [0, 1, 0],
                distance: 0,
                distortion: 2.8,
                clipBias: 0.008,
                resolutionScale: 0.5,
                generateMipmaps: true,
              },
            })
            .unwrap();
        }
        propagateTransforms(world).unwrap();
        host.renderWorld(world, { width: W, height: H }).unwrap();
        host.renderWorld(world, { width: W, height: H, readbackTicketId: 303 }).unwrap();
        const pixels = (await host.readbackTicket(303)).unwrap().pixels;
        // Sample grazing far ocean strip just below horizon (rows 68..86).
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = 68; y <= 86; y++) {
          for (let x = 24; x < W - 24; x++) {
            const o = (y * W + x) * 4;
            r += pixels[o] ?? 0;
            g += pixels[o + 1] ?? 0;
            b += pixels[o + 2] ?? 0;
            n += 1;
          }
        }
        return [r / n, g / n, b / n] as const;
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const withoutPlanar = await renderFarOcean(false);
    const withPlanar = await renderFarOcean(true);
    const lumaNo =
      0.2126 * withoutPlanar[0] + 0.7152 * withoutPlanar[1] + 0.0722 * withoutPlanar[2];
    const lumaYes = 0.2126 * withPlanar[0] + 0.7152 * withPlanar[1] + 0.0722 * withPlanar[2];
    // Far ocean with PlanarReflection must remain bright blue sky-reflected (never muddy dark grey-brown).
    expect(lumaYes).toBeGreaterThan(lumaNo * 0.8);
    expect(withPlanar[2]).toBeGreaterThan(withPlanar[0] + 10);
  });

  it('WaterZone.farMaterialGuid applies far optical parameters to far ocean and SLW shallow seabed caustics respond to causticsMaxIntensity', {
    timeout: 180_000,
  }, async () => {
    // 1. Verify WaterZone.farMaterialGuid controls far ocean scattering/absorption beyond innerSpan.
    const renderFarBranch = async (farScattering: readonly [number, number, number]) => {
      const W = 128;
      const H = 96;
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const pkgId = definePackageId(
          '01900000-0000-7000-8000-00000000c888',
          `far-mat-${farScattering[0]}`,
        );
        const family = buildWaterMaterialFamily(
          pkgId,
          'material/water',
          {
            absorptionPerM: [0.35, 0.08, 0.04],
            scatteringPerM: [0.02, 0.05, 0.08],
            roughness: 0.04,
            specular: 0.05,
            foamAmount: 0,
            surfaceCrestFoamAmount: 0,
            causticsMaxIntensity: 0,
          },
          {
            branchValues: {
              far: {
                absorptionPerM: [0.05, 0.05, 0.05],
                scatteringPerM: [...farScattering],
                specular: 0.05,
              },
            },
          },
        );
        const oceanRaw = family.outputs['material/water/ocean'];
        const farRaw = family.outputs['material/water/far'];
        if (!oceanRaw || !farRaw) throw new Error('Missing ocean or far water material output');
        publishRuntimeAssets(assets, [
          {
            guid: family.guids.ocean,
            asset: {
              kind: 'material',
              passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
              parameters: oceanRaw.parameters,
              values: oceanRaw.values,
            } as unknown as MaterialAsset,
          },
          {
            guid: family.guids.far,
            asset: {
              kind: 'material',
              passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
              parameters: farRaw.parameters,
              values: farRaw.values,
            } as unknown as MaterialAsset,
          },
        ]);
        (await assets.load(family.guids.ocean, 'material')).unwrap();
        (await assets.load(family.guids.far, 'material')).unwrap();

        const zoneAsset: WaterZoneAsset = {
          kind: 'water-zone',
          extentM: { spanXM: 64, spanZM: 64 },
          tileSizeM: 16,
          tessellationFactor: 8,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 128, heightPx: 128 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: true,
          },
          farExtentM: { spanXM: 8192, spanZM: 8192 },
          farMaterialGuid: family.guids.far,
        };
        const zoneHandle = assets.create(zoneAsset as never).unwrap();
        const bodyAsset: WaterBodyAsset = {
          kind: 'water-body',
          type: 'ocean',
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0.05,
          spline: {
            closed: true,
            points: [mkPt(0, -32, -32), mkPt(1, 32, -32), mkPt(2, 32, 32), mkPt(3, -32, 32)],
            interpolationVersion: 'water-spline/2',
          },
          surfaceMaterialGuid: family.guids.ocean,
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
          fixedWaterDepthM: 30,
        };
        const bodyHandle = assets.create(bodyAsset as never).unwrap();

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
              direction: [0.1, -0.95, -0.2],
              color: [1, 1, 1],
              intensity: 6,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({ component: Skylight, data: { color: [0.8, 0.8, 0.8], intensity: 1.2 } })
          .unwrap();

        // Position camera far outside the 64m inner zone (z = -240m) looking down at far ocean.
        const eye: [number, number, number] = [0, 18, -240];
        const target: [number, number, number] = [0, 0, -280];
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
                ...perspective({ fov: Math.PI / 3, aspect: W / H, near: 0.25, far: 2000 }),
                clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_ACES_FILMIC,
              },
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();
        host.renderWorld(world, { width: W, height: H, readbackTicketId: 401 }).unwrap();
        const px = (await host.readbackTicket(401)).unwrap().pixels;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = 32; y < 64; y++) {
          for (let x = 32; x < 96; x++) {
            const o = (y * W + x) * 4;
            r += px[o] ?? 0;
            g += px[o + 1] ?? 0;
            b += px[o + 2] ?? 0;
            n += 1;
          }
        }
        return [r / n, g / n, b / n] as const;
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const farRed = await renderFarBranch([0.85, 0.02, 0.02]);
    const farBlue = await renderFarBranch([0.02, 0.02, 0.85]);
    expect(farRed[0] - farRed[2]).toBeGreaterThan(20);
    expect(farBlue[2] - farBlue[0]).toBeGreaterThan(20);

    // 2. Verify SLW shallow seabed caustics: visible bright filaments when causticsMaxIntensity=1,
    //    cleanly disabled when causticsMaxIntensity=0.
    const renderCausticsCase = async (causticsMaxIntensity: number) => {
      const W = 96;
      const H = 96;
      const kernel = await createOwnedHeadlessKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      try {
        const pkgId = definePackageId(
          '01900000-0000-7000-8000-00000000c999',
          `caustics-${causticsMaxIntensity}`,
        );
        const family = buildWaterMaterialFamily(pkgId, 'material/water', {
          absorptionPerM: [0.18, 0.05, 0.03],
          scatteringPerM: [0.01, 0.02, 0.02],
          roughness: 0.02,
          normalStrength: 0.0,
          distantNormalStrength: 0.0,
          foamAmount: 0.0,
          surfaceCrestFoamAmount: 0.0,
          causticsMaxIntensity,
        });
        const oceanRaw = family.outputs['material/water/ocean'];
        if (!oceanRaw) throw new Error('Missing ocean output');
        publishRuntimeAssets(assets, [
          {
            guid: family.guids.ocean,
            asset: {
              kind: 'material',
              passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
              parameters: oceanRaw.parameters,
              values: oceanRaw.values,
            } as unknown as MaterialAsset,
          },
        ]);
        (await assets.load(family.guids.ocean, 'material')).unwrap();

        const cols = 16;
        const rows = 16;
        const sandMat = assets
          .create(Materials.standard({ baseColor: [0.45, 0.42, 0.36, 1], roughness: 0.95 }))
          .unwrap();
        const terrainHandle = assets
          .create({
            kind: 'terrain',
            columns: cols,
            rows,
            spacing: 2,
            subsectionVertices: cols,
            heights: new Float32Array(cols * rows).fill(-0.8),
            weights: new Float32Array(cols * rows).fill(1),
            layers: [{ material: sandMat, blend: 'weight', period: 4 }],
            materialEncoding: { kind: 'weights' },
            heightRange: [-1.5, 1.5],
            sections: [],
            grids: [],
          } as unknown as TerrainAsset)
          .unwrap();
        const bodyHandle = assets
          .create({
            kind: 'water-body',
            type: 'ocean',
            baseHeightM: 0,
            overlapPriority: 0,
            maxWaveHeightM: 0.01,
            spline: {
              closed: true,
              points: [
                mkPt(0, -16, -16, 0.8),
                mkPt(1, 16, -16, 0.8),
                mkPt(2, 16, 16, 0.8),
                mkPt(3, -16, 16, 0.8),
              ],
              interpolationVersion: 'water-spline/2',
            },
            surfaceMaterialGuid: family.guids.ocean,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: { type: 'none', enabled: false },
            queryFootprint: [
              [-16, -16],
              [16, -16],
              [16, 16],
              [-16, 16],
            ],
            oceanExtentM: [32, 32],
            oceanCenterM: [0, 0],
            fixedWaterDepthM: 0.8,
          } as WaterBodyAsset as never)
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: [-15, 0, -15] } },
            { component: Terrain, data: { asset: terrainHandle } },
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
              direction: [0.15, -0.95, -0.2],
              color: [1, 1, 1],
              intensity: 2.2,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({ component: Skylight, data: { color: [0.3, 0.35, 0.4], intensity: 0.3 } })
          .unwrap();
        const eye: [number, number, number] = [0, 6, 0.1];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 0, -1]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
                clearColor: new Float32Array([0.1, 0.1, 0.1, 1]),
                antialias: 0,
                bloom: 0,
                exposure: 1.0,
                tonemap: TONEMAP_ACES_FILMIC,
              },
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();
        host
          .renderWorld(world, { width: W, height: H, elapsedSeconds: 1.25, readbackTicketId: 402 })
          .unwrap();
        const px = (await host.readbackTicket(402)).unwrap().pixels;
        const lumas: number[] = [];
        for (let y = 20; y < 76; y++) {
          for (let x = 20; x < 76; x++) {
            const o = (y * W + x) * 4;
            lumas.push(
              0.2126 * (px[o] ?? 0) + 0.7152 * (px[o + 1] ?? 0) + 0.0722 * (px[o + 2] ?? 0),
            );
          }
        }
        const mean = lumas.reduce((a, b) => a + b, 0) / lumas.length;
        const stddev = Math.sqrt(
          lumas.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / lumas.length,
        );
        return { mean, stddev };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const causticsOff = await renderCausticsCase(0.0);
    const causticsOn = await renderCausticsCase(1.0);
    // Sunlit shallow seabed with causticsMaxIntensity=1.0 is visibly brighter with clear caustic web contrast.
    expect(causticsOn.mean).toBeGreaterThan(causticsOff.mean + 4.0);
    expect(causticsOn.stddev).toBeGreaterThan(causticsOff.stddev + 3.0);
  });
});
