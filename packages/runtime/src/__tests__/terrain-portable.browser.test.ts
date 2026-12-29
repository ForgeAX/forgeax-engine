import { World } from '@forgeax/engine-ecs';
import { Camera, DirectionalLight, samplerContribution } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { installTerrainAssetHooks, terrainContribution } from '@forgeax/engine-terrain/assets';
import { installTerrainRenderHostBridge } from '@forgeax/engine-terrain/render';
import { type AssetDecoderContributionRef, standardSurfaceParameters } from '@forgeax/engine-types';
import { assert, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { defaultAssetDecoderContributions } from '../asset-contributions';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import {
  base64Bytes,
  captureForwardGtaoLinearHdr,
  rgba16FloatPixel,
} from './helpers/forward-gtao-capture';
import { recordKernelDevice } from './helpers/kernel-device-recording';

installTerrainAssetHooks();
installTerrainRenderHostBridge();
const terrainAssetDecoderContributions: readonly AssetDecoderContributionRef[] = [
  ...defaultAssetDecoderContributions,
  terrainContribution as unknown as AssetDecoderContributionRef,
];

it.each([
  { backend: 'webgpu', encoding: 'weights' },
  { backend: 'webgpu', encoding: 'ids' },
  { backend: 'wgpu-webgl2', encoding: 'weights' },
  { backend: 'wgpu-webgl2', encoding: 'ids' },
] as const)('renders edited native Terrain on $backend ($encoding)', { timeout: 120_000 }, async ({
  backend,
  encoding,
}) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...recording.options,
    assetDecoderContributions: terrainAssetDecoderContributions,
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  const host = created.value;
  const failures: unknown[] = [];
  const unsubscribe = host.renderer.subscribe((event) => {
    if (event.kind === 'error') failures.push(event.error);
  });
  let state = 0;
  let editFrameBase64: string | undefined;
  const assets = host.assets;
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });
  const lease = host.renderer.attach(world).unwrap();
  registerPropagateTransforms(world);
  world.components.register(Terrain).unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.1, -1, 0.2],
        intensity: 0.05,
        mapSize: 128,
        cascadeCount: 1,
        shadowDistance: 8,
      },
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 3, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
      { component: Camera, data: { fov: 1, aspect: 1, near: 0.1, far: 100, antialias: 0 } },
    )
    .unwrap();
  const layerImage = assets
    .create({
      kind: 'texture',
      format: 'rgba8unorm',
      colorSpace: 'linear',
      shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
      mips: { kind: 'none' },
      data: new Uint8Array([255, 255, 255, 255]),
    })
    .unwrap();
  const layers = [
    [1, 0, 0],
    [0, 1, 0],
  ].map((color) =>
    assets
      .create({
        kind: 'material',
        parameters: standardSurfaceParameters([
          { name: 'baseColorTexture', type: 'texture' },
          { name: 'emissiveTexture', type: 'texture' },
        ]),
        colorSpace: 'linear',
        values: {
          baseColor: [...color, 1],
          emissive: color,
          emissiveIntensity: 1,
          baseColorTexture: layerImage,
          emissiveTexture: layerImage,
        },
        passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
      })
      .unwrap(),
  );
  const root = assets
    .create({
      kind: 'terrain',
      columns: 2,
      rows: 2,
      subsectionVertices: 2,
      spacing: 2,
      heights: new Float32Array(4),
      weights: new Float32Array([1, 0, 1, 0, 1, 0, 1, 0]),
      layers: layers.map((material) => ({ material, blend: 'weight' as const })),
      materialEncoding:
        encoding === 'ids' ? { kind: 'ids', maxWeightError: 0.01 } : { kind: 'weights' },
    })
    .unwrap();
  const entity = world
    .spawn(
      { component: Transform, data: { pos: [-1, 0, -1] } },
      { component: Terrain, data: { asset: root, forcedLod: 0 } },
    )
    .unwrap();

  const draw = async () => {
    world.update().unwrap();
    return drawReadyFrame(host.renderer, { source: lease });
  };
  const read = async (): Promise<number[][]> => {
    if (backend === 'wgpu-webgl2' && state === 3) {
      const pending = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      await draw();
      (await recording.recorder.frameBoundary()).unwrap();
      const capturedFrame = await pending;
      if (capturedFrame.ok) editFrameBase64 = base64Bytes(capturedFrame.value.bytes);
    }
    for (let frame = 0; frame < 60; frame++) await draw();
    const captured = await captureForwardGtaoLinearHdr(host.renderer, draw);
    const shot = await page.elementLocator(canvas).screenshot({ base64: true });
    const prefix = `artifacts/webgl2-six/terrain/${backend}-${encoding}-${state++}`;
    await commands.writeFile(
      `${prefix}.png`,
      typeof shot === 'string' ? shot : shot.base64,
      'base64',
    );
    const samples = [24, 40].map((x) => {
      if (captured.format === 'rgba16float')
        return Array.from(rgba16FloatPixel(captured, x, 32), (v) => v * 255);
      const at = 32 * captured.bytesPerRow + x * 4;
      const bytes = captured.bytes;
      return [
        bytes[at + (captured.format.startsWith('bgra') ? 2 : 0)] ?? 0,
        bytes[at + 1] ?? 0,
        bytes[at + (captured.format.startsWith('bgra') ? 0 : 2)] ?? 0,
      ];
    });
    if (editFrameBase64 !== undefined) {
      const phase = samples.every((sample) => (sample[2] ?? 0) > 150) ? 'after' : 'before';
      await commands.writeFile(
        `artifacts/webgl2-six/terrain/${backend}-${encoding}-material-edit-${phase}.rhitape`,
        editFrameBase64,
        'base64',
      );
      editFrameBase64 = undefined;
    }
    await commands.writeFile(
      `${prefix}.json`,
      JSON.stringify({
        receipt: captured.receipt,
        format: captured.format,
        samples,
        completedFrames: 60,
      }),
    );
    return samples;
  };

  try {
    expect(host.renderer.inspect().capabilities.backendKind).toBe(backend);
    const before = await read();
    assets.update(root, { weights: new Float32Array([0, 1, 0, 1, 0, 1, 0, 1]) }).unwrap();
    const after = await read();
    for (const sample of before) {
      expect(sample[0]).toBeGreaterThan(150);
      expect(sample[1]).toBeLessThan(30);
    }
    for (const sample of after) {
      expect(sample[1]).toBeGreaterThan(150);
      expect(sample[0]).toBeLessThan(30);
    }
    assets.update(root, { heights: new Float32Array(4).fill(0.25) }).unwrap();
    const elevated = await read();
    for (const sample of elevated) {
      expect(sample[1]).toBeGreaterThan(150);
      expect(sample[0]).toBeLessThan(30);
    }
    const greenLayer = layers[1];
    assert(greenLayer);
    assets
      .update(greenLayer, { values: { baseColor: [0, 0, 1, 1], emissive: [0, 0, 1] } })
      .unwrap();
    for (const sample of await read()) {
      expect(sample[2]).toBeGreaterThan(150);
      expect(sample[1]).toBeLessThan(30);
    }
    assets
      .writeRange(layerImage, {
        origin: { x: 0, y: 0 },
        size: { width: 1, height: 1 },
        data: new Uint8Array([0, 0, 0, 255]),
      })
      .unwrap();
    for (const sample of await read())
      for (const channel of sample) expect(channel).toBeLessThan(30);
    assets
      .update(layerImage, {
        shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
        data: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]),
      })
      .unwrap();
    for (const sample of await read()) {
      expect(sample[2]).toBeGreaterThan(150);
      expect(sample[1]).toBeLessThan(30);
    }
    expect(world.get(entity, Terrain).unwrap().asset).toBe(root);
    expect(failures).toEqual([]);
  } finally {
    unsubscribe();
    lease.dispose();
    await host.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
});

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('renders GPU triplanar cliff, macro detail, and custom surfaceWgsl on %s', {
  timeout: 120_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...recording.options,
    assetDecoderContributions: terrainAssetDecoderContributions,
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  const host = created.value;
  const failures: unknown[] = [];
  const unsubscribe = host.renderer.subscribe((event) => {
    if (event.kind === 'error') failures.push(event.error);
  });
  const assets = host.assets;
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });
  const lease = host.renderer.attach(world).unwrap();
  registerPropagateTransforms(world);
  world.components.register(Terrain).unwrap();

  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.0, -0.35, -0.94],
        intensity: 0.4,
        mapSize: 128,
        cascadeCount: 1,
        shadowDistance: 32,
      },
    })
    .unwrap();
  // Face the vertical cliff wall along -Z
  world
    .spawn(
      { component: Transform, data: { pos: [6, 4, 14], quat: [0, 0, 0, 1] } },
      { component: Camera, data: { fov: 0.85, aspect: 1, near: 0.1, far: 100, antialias: 0 } },
    )
    .unwrap();

  // Horizontal red/blue bands along texture V so triplanar projects vertical strata on a Z-facing cliff
  const tw = 16;
  const th = 16;
  const stripeData = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const redBand = y < th / 2;
    for (let x = 0; x < tw; x++) {
      const o = (y * tw + x) * 4;
      stripeData[o] = redBand ? 245 : 20;
      stripeData[o + 1] = 25;
      stripeData[o + 2] = redBand ? 20 : 245;
      stripeData[o + 3] = 255;
    }
  }
  const stripeTex = assets
    .create({
      kind: 'texture',
      format: 'rgba8unorm',
      colorSpace: 'linear',
      shape: { viewDimension: '2d', extent: { width: tw, height: th } },
      mips: { kind: 'none' },
      data: stripeData,
    })
    .unwrap();
  const cliffMat = assets
    .create({
      kind: 'material',
      parameters: standardSurfaceParameters([
        { name: 'baseColorTexture', type: 'texture' },
        { name: 'emissiveTexture', type: 'texture' },
      ]),
      colorSpace: 'linear',
      values: {
        baseColor: [1, 1, 1, 1],
        emissive: [0.75, 0.75, 0.75],
        emissiveIntensity: 1,
        roughness: 0.85,
        baseColorTexture: stripeTex,
        emissiveTexture: stripeTex,
      },
      passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
    })
    .unwrap();

  const n = 8;
  const heights = new Float32Array(n * n);
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      heights[z * n + x] = z <= 2 ? 10 : z === 3 ? 5 : 0;
    }
  }
  const surfaceWgsl = /* wgsl */ `
fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
  var out = base;
  let pulse = abs(sin(in.time)) * in.params.x;
  // Gate on absolute worldPos.y (> 2.0m while camera sits at y = 4.0m) so a missing
  // subsurface_profile_meta guard or inverted translated_world_origin sign fails immediately.
  let worldHeightOk = step(2.0, in.worldPos.y) * step(in.worldPos.y, 12.0);
  out.emissive = out.emissive + vec3<f32>(0.0, 1.2 * pulse * step(0.3, in.slope) * worldHeightOk, 0.0);
  return out;
}`;
  const root = assets
    .create({
      kind: 'terrain',
      columns: n,
      rows: n,
      subsectionVertices: n,
      spacing: 2,
      heights,
      weights: new Float32Array(n * n).fill(1),
      materialEncoding: { kind: 'ids', maxWeightError: 0.01 },
      layers: [
        {
          material: cliffMat,
          blend: 'weight',
          period: 4,
          projection: 'triplanar',
          triplanarSharpness: 6,
          macroPeriod: 16,
          macroVariation: 0.25,
        },
      ],
      surfaceWgsl,
      surfaceParams: [1, 0, 0, 0],
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: Terrain, data: { asset: root, forcedLod: 0 } },
    )
    .unwrap();

  let sampleTimeSeconds = 0;
  const draw = async () => {
    world.update().unwrap();
    return drawReadyFrame(host.renderer, { source: lease, sampleTimeSeconds });
  };
  const readGrid = async () => {
    for (let frame = 0; frame < 6; frame++) await draw();
    const captured = await captureForwardGtaoLinearHdr(host.renderer, draw);
    const sample = (x: number, y: number): [number, number, number] => {
      if (captured.format === 'rgba16float') {
        const p = rgba16FloatPixel(captured, x, y);
        return [p[0] * 255, p[1] * 255, p[2] * 255];
      }
      const at = y * captured.bytesPerRow + x * 4;
      const b = captured.bytes;
      return [
        b[at + (captured.format.startsWith('bgra') ? 2 : 0)] ?? 0,
        b[at + 1] ?? 0,
        b[at + (captured.format.startsWith('bgra') ? 0 : 2)] ?? 0,
      ];
    };
    let minRb = Infinity;
    let maxRb = -Infinity;
    let greenSum = 0;
    let count = 0;
    for (let y = 12; y < 52; y += 2) {
      const [r, g, b] = sample(32, y);
      const rb = r - b;
      if (rb < minRb) minRb = rb;
      if (rb > maxRb) maxRb = rb;
      greenSum += g;
      count += 1;
    }
    return { rbSpread: maxRb - minRb, avgGreen: greenSum / Math.max(1, count) };
  };

  try {
    expect(host.renderer.inspect().capabilities.backendKind).toBe(backend);
    sampleTimeSeconds = 0;
    const t0 = await readGrid();
    sampleTimeSeconds = Math.PI / 2;
    const t1 = await readGrid();

    expect(failures).toEqual([]);
    // Both WebGPU and WebGL2 render sharp vertical red/blue triplanar cliff bands (no planar stretch!)
    expect(t0.rbSpread, JSON.stringify({ backend, t0, t1 })).toBeGreaterThan(100);
    // Advancing sampleTimeSeconds drives custom evaluate_terrain_surface green slope pulse on both backends!
    expect(t1.avgGreen - t0.avgGreen, JSON.stringify({ backend, t0, t1 })).toBeGreaterThan(80);
  } finally {
    unsubscribe();
    lease.dispose();
    await host.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
});

it.each([
  // 5 layers -> output depth = 6 (multiple of 6); 4 unique 3-map materials -> staging = 12 (multiple of 6)
  { label: '5-layer depth=6 staging=12', layerCount: 5, uniqueTriplets: 4 },
  // 6 layers -> output depth = 7; 6 unique 3-map materials -> staging = 18 (multiple of 6)
  { label: '6-layer depth=7 staging=18', layerCount: 6, uniqueTriplets: 6 },
] as const)('bakes square 2d-array terrains with cube-multiple layer counts on wgpu-webgl2 ($label)', {
  timeout: 120_000,
}, async ({ layerCount, uniqueTriplets }) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, 'wgpu-webgl2');
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...recording.options,
    assetDecoderContributions: terrainAssetDecoderContributions,
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  const host = created.value;
  const failures: unknown[] = [];
  const unsubscribe = host.renderer.subscribe((event) => {
    if (event.kind === 'error') failures.push(event.error);
  });
  try {
    const assets = host.assets;
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    const lease = host.renderer.attach(world).unwrap();
    registerPropagateTransforms(world);
    world.components.register(Terrain).unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0.1, -1, 0.2],
          intensity: 0.4,
          mapSize: 128,
          cascadeCount: 1,
          shadowDistance: 8,
        },
      })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [0, 3, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
        },
        { component: Camera, data: { fov: 1, aspect: 1, near: 0.1, far: 100, antialias: 0 } },
      )
      .unwrap();

    const makeSquareTex = (r: number, g: number, b: number, srgb: boolean) => {
      const sz = 16;
      const data = new Uint8Array(sz * sz * 4);
      for (let i = 0; i < sz * sz; i++) {
        data[i * 4] = r;
        data[i * 4 + 1] = g;
        data[i * 4 + 2] = b;
        data[i * 4 + 3] = 255;
      }
      return assets
        .create({
          kind: 'texture',
          format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
          colorSpace: srgb ? 'srgb' : 'linear',
          shape: { viewDimension: '2d', extent: { width: sz, height: sz } },
          mips: { kind: 'none' },
          data,
        })
        .unwrap();
    };

    const topMatIdx = (layerCount - 1) % uniqueTriplets;
    let sharedHeightTex: ReturnType<typeof makeSquareTex> | undefined;
    const mats = Array.from({ length: uniqueTriplets }, (_, idx) => {
      const isTop = idx === topMatIdx;
      const baseTex = makeSquareTex(isTop ? 230 : 40, isTop ? 60 : 120, isTop ? 40 : 210, true);
      const normTex = makeSquareTex(128, 128, 255, false);
      const mrTex = makeSquareTex(255, 210, 0, false);
      if (idx === 0) sharedHeightTex = mrTex;
      return assets
        .create({
          kind: 'material',
          parameters: standardSurfaceParameters([
            { name: 'baseColorTexture', type: 'texture' },
            { name: 'normalTexture', type: 'texture' },
            { name: 'metallicRoughnessTexture', type: 'texture' },
            { name: 'emissiveTexture', type: 'texture' },
          ]),
          colorSpace: 'linear',
          values: {
            baseColor: [1, 1, 1, 1],
            emissive: [0.8, 0.8, 0.8],
            emissiveIntensity: 1,
            roughness: 1,
            metallic: 0,
            baseColorTexture: baseTex,
            normalTexture: normTex,
            metallicRoughnessTexture: mrTex,
            emissiveTexture: baseTex,
          },
          passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
        })
        .unwrap();
    });

    const weights = new Float32Array(4 * layerCount);
    for (let v = 0; v < 4; v++) {
      // Blend layer 1 (blue) and top layer (red, height=1.0 via shared mrTex R=255 so unique
      // staging image count stays an exact multiple of 6: 12 or 18) with weightDetail enabled.
      weights[v * layerCount + 1] = 0.5;
      weights[v * layerCount + (layerCount - 1)] = 0.5;
    }
    const detailTex = makeSquareTex(128, 128, 128, false);
    assert(sharedHeightTex);
    const heightTex = sharedHeightTex;
    const root = assets
      .create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        subsectionVertices: 2,
        spacing: 2,
        heights: new Float32Array(4),
        weights,
        materialEncoding: { kind: 'ids', maxWeightError: 0.01 },
        weightDetail: { texture: detailTex, period: 4, strength: 1.0 },
        layers: Array.from({ length: layerCount }, (_, i) => {
          const mat = mats[i % mats.length];
          assert(mat);
          return i === layerCount - 1
            ? {
                material: mat,
                blend: 'height' as const,
                height: heightTex,
                heightRange: [0, 1] as const,
                period: 2,
              }
            : {
                material: mat,
                blend: 'weight' as const,
                period: 2,
              };
        }),
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [-1, 0, -1] } },
        { component: Terrain, data: { asset: root, forcedLod: 0 } },
      )
      .unwrap();

    const draw = async () => {
      world.update().unwrap();
      return drawReadyFrame(host.renderer, { source: lease });
    };
    for (let f = 0; f < 10; f++) await draw();
    const captured = await captureForwardGtaoLinearHdr(host.renderer, draw);
    const px =
      captured.format === 'rgba16float'
        ? Array.from(rgba16FloatPixel(captured, 32, 32), (v) => v * 255)
        : [
            captured.bytes[32 * captured.bytesPerRow + 32 * 4] ?? 0,
            captured.bytes[32 * captured.bytesPerRow + 32 * 4 + 1] ?? 0,
            captured.bytes[32 * captured.bytesPerRow + 32 * 4 + 2] ?? 0,
          ];
    expect(failures).toEqual([]);
    // Top layer uses mats[(layerCount - 1) % uniqueTriplets] (idx > 0 -> warm red-orange [220, 80, 60] sRGB).
    // Top layer (red, height=1.0) wins over layer 1 (blue, weight=0.5) via IDs height-blend (~67% red).
    const r = px[0] ?? 0;
    const b = px[2] ?? 0;
    expect(r, JSON.stringify({ layerCount, uniqueTriplets, px })).toBeGreaterThan(95);
    expect(r - b, JSON.stringify({ layerCount, uniqueTriplets, px })).toBeGreaterThan(35);
    lease.dispose();
  } finally {
    unsubscribe();
    await host.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
});
