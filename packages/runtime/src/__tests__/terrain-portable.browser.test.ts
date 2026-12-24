import { terrainContribution } from '@forgeax/engine-assets-runtime/terrain';
import { World } from '@forgeax/engine-ecs';
import { Camera, DirectionalLight, samplerContribution } from '@forgeax/engine-render';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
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

const terrainAssetDecoderContributions: readonly AssetDecoderContributionRef[] =
  defaultAssetDecoderContributions.map((contribution) =>
    contribution.kind.kind === 'terrain'
      ? (terrainContribution as unknown as AssetDecoderContributionRef)
      : contribution,
  );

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
