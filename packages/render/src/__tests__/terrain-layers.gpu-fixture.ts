import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import type { RhiDevice } from '@forgeax/engine-rhi';
import { _internal_getRawDevice, rhi } from '@forgeax/engine-rhi-webgpu';
import { standardSurfaceParameters, type TextureAsset } from '@forgeax/engine-types';
import { assert, expect, vi } from 'vitest';
import { samplerContribution } from '../assets/asset-decoders';
import { GpuResidencyCache } from '../device/gpu-residency';
import { worldRenderResources } from '../publication/resource-scope';
import { defaultMaterialSnapshot } from '../render-system-extract';
import { TerrainLayers } from '../terrain/layers';
import { TerrainSourceCache } from '../terrain/source';

/** Real shared material/image rows, narrow uploads and fixed old/new roots in one submission. */
export async function verifyTerrainLayerEdits(
  sampling: string,
  backend: { readonly rhi: typeof rhi } = { rhi },
  suppliedDevice?: RhiDevice,
) {
  const device =
    suppliedDevice ??
    (await (await backend.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const raw = backend.rhi === rhi ? _internal_getRawDevice(device) : undefined;
  raw?.pushErrorScope('validation');
  const registry = new AssetRegistry(),
    world = new World({ assets: registry });
  registry.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const pixels = Uint8Array.from(Array.from({ length: 64 }, () => [255, 128, 0, 255]).flat());
  const texture = registry
    .create({
      kind: 'texture',
      format: 'rgba8unorm',
      colorSpace: 'linear',
      shape: { viewDimension: '2d', extent: { width: 8, height: 8 } },
      mips: { kind: 'none' },
      data: pixels,
    })
    .unwrap();
  const layer = registry
    .create({
      kind: 'material',
      colorSpace: 'linear',
      parameters: standardSurfaceParameters([{ name: 'baseColorTexture', type: 'texture' }]),
      values: { baseColor: [1, 1, 1, 1], baseColorTexture: texture },
      passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
    })
    .unwrap();
  const terrain = () =>
    registry
      .create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        spacing: 1,
        subsectionVertices: 2,
        heights: new Float32Array(4),
        weights: new Float32Array(4).fill(1),
        layers: [{ material: layer, blend: 'weight' }],
      })
      .unwrap();
  const first = terrain(),
    second = terrain();
  const store = new GpuResidencyCache();
  store.configureGpuDevice(device, undefined, device.caps);
  const owner = new TerrainLayers(
      () => store,
      () => device,
      {
        createShaderModule: (descriptor) =>
          backend.rhi.createShaderModuleImmediate(device, descriptor),
      },
    ),
    sources = new TerrainSourceCache();
  const a = sources.resolve(worldRenderResources(world), first),
    b = sources.resolve(worldRenderResources(world), second);
  const observer = registry.observe().unwrap();
  const writes = vi.spyOn(device.queue, 'writeBuffer');
  const adopted = () => {
    const batch = observer.read().unwrap();
    for (const change of batch.changes) {
      const content = runtimeAssets(registry).borrow<TextureAsset>(change.handle).unwrap();
      store
        .adoptTextureChange(
          change,
          content.kind === 'texture' ? content : undefined,
          worldRenderResources(world),
        )
        .unwrap();
    }
    owner.adopt(worldRenderResources(world), batch.changes);
    sources.adopt(worldRenderResources(world), batch.changes);
    batch.accept();
    return batch.changes.map((change) => change.handle);
  };
  const fixed = (source = a) => {
    const snapshot = { ...defaultMaterialSnapshot() };
    owner.bind(snapshot, owner.capture(worldRenderResources(world), source));
    return snapshot;
  };
  const layout = device
    .createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 2, buffer: { type: 'uniform' } },
        ...[1, 2, 4, 6].map((binding) => ({
          binding,
          visibility: 2,
          texture: { sampleType: 'float' as const, viewDimension: '2d-array' as const },
        })),
        ...[5, 7, 8, 9].map((binding) => ({
          binding,
          visibility: 2,
          sampler: { type: 'filtering' as const },
        })),
      ],
    })
    .unwrap();
  const shader = (
    await backend.rhi.createShaderModule(device, {
      code: `
struct SurfaceInput { uv0: vec2<f32> }
struct Material { terrainLayerRoots: vec4<f32>, terrainLayerLevels: vec4<f32>, offset: u32, pad: u32, uv: vec2<f32> }
@group(0) @binding(0) var<uniform> material: Material;
@group(0) @binding(1) var terrainColorLayers: texture_2d_array<f32>;
@group(0) @binding(5) var terrainColorLayers_sampler: sampler;
@group(0) @binding(2) var terrainNormalHeightLayers: texture_2d_array<f32>;
@group(0) @binding(7) var terrainNormalHeightLayers_sampler: sampler;
@group(0) @binding(4) var terrainOrmLayers: texture_2d_array<f32>;
@group(0) @binding(8) var terrainOrmLayers_sampler: sampler;
@group(0) @binding(6) var terrainEmissionLayers: texture_2d_array<f32>;
@group(0) @binding(9) var terrainEmissionLayers_sampler: sampler;
${sampling.replace(/^#.*\n/gm, '')}
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4<f32> {
  let p=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0)); return vec4<f32>(p[i],0.0,1.0);
}
@fragment fn run()->@location(0) vec4<f32> {
  let layer=terrain_layer(0, material.uv, vec2<f32>(0.0), vec2<f32>(0.0));
  if(material.pad==1u) { return layer.normalHeight; }
  if(material.pad==2u) { return vec4<f32>(layer.orm,0.0); }
  if(material.pad==3u) { return vec4<f32>(layer.emission,0.0); }
  return layer.color;
}
`,
    })
  ).unwrap();
  const pipeline = device
    .createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
      vertex: { module: shader, entryPoint: 'vs', buffers: [] },
      fragment: { module: shader, entryPoint: 'run', targets: [{ format: 'rgba32float' }] },
      primitive: { topology: 'triangle-list' },
    })
    .unwrap();
  const output = device
    .createTexture({
      size: { width: 1, height: 8, depthOrArrayLayers: 1 },
      format: 'rgba32float',
      usage: 17,
    })
    .unwrap();
  const outputView = device.createTextureView(output, {}).unwrap();
  const read = device.createBuffer({ size: 8 * 256, usage: 9 }).unwrap();
  const run = async (snapshots: ReturnType<typeof fixed>[], uv = [0.3125, 0.3125], channel = 0) => {
    const encoder = device.createCommandEncoder().unwrap();
    const buffers = [];
    for (const [index, snapshot] of snapshots.entries()) {
      const data = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...uv]);
      new Uint32Array(data.buffer).set([index, channel], 8);
      const uniform = device.createBuffer({ size: 48, usage: 72 }).unwrap();
      buffers.push(uniform);
      device.queue.writeBuffer(uniform, 0, data).unwrap();
      const layers = [
        'terrainColorLayers',
        'terrainNormalHeightLayers',
        'terrainOrmLayers',
        'terrainEmissionLayers',
      ].map((name) => {
        const texture = owner.texture(snapshot, name);
        assert(texture);
        return texture;
      });
      const group = device
        .createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: { kind: 'buffer', value: { buffer: uniform } } },
            ...layers.flatMap((layer, i) => {
              const textureBinding = [1, 2, 4, 6][i];
              const samplerBinding = [5, 7, 8, 9][i];
              assert(textureBinding !== undefined && samplerBinding !== undefined);
              return [
                {
                  binding: textureBinding,
                  resource: { kind: 'textureView' as const, value: layer.textureView },
                },
                {
                  binding: samplerBinding,
                  resource: { kind: 'sampler' as const, value: layer.sampler },
                },
              ];
            }),
          ],
        })
        .unwrap();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: outputView, loadOp: 'load', storeOp: 'store' }],
      });
      pass.setViewport(0, index, 1, 1, 0, 1);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
    encoder.copyTextureToBuffer(
      { texture: output },
      { buffer: read, bytesPerRow: 256, rowsPerImage: snapshots.length },
      { width: 1, height: snapshots.length, depthOrArrayLayers: 1 },
    );
    const uploads = store.prepareTextureMips().unwrap();
    device.queue
      .submit([
        ...(uploads?.buffer === undefined ? [] : [uploads.buffer]),
        encoder.finish().unwrap(),
      ])
      .unwrap();
    uploads?.complete(true);
    const mapping = (await read.mapAsync(1)).unwrap();
    const bytes = mapping.getMappedRange().unwrap();
    const result = snapshots.flatMap((_, index) =>
      Array.from(new Float32Array(bytes.slice(index * 256, index * 256 + 16))),
    );
    mapping.unmap();
    for (const buffer of buffers) device.destroyBuffer(buffer).unwrap();
    return result;
  };
  // The derived layer is rgba16float. WebGPU leaves the precision of a filtered
  // sample implementation-defined: Vulkan returns the f32 blend, while Apple GPUs
  // return a filtered half-float texture at half precision (0.316650390625 for
  // the 0.3167724609375 midpoint). One half-float spacing of the expected value
  // stays orders of magnitude below the sRGB-after-filter falsifier (~0.15).
  const halfFloatSpacing = (value: number) =>
    value === 0 ? 2 ** -24 : 2 ** (Math.floor(Math.log2(Math.abs(value))) - 10);
  // Layers sample trilinearly with explicit gradients, so every layer read is a
  // filtered sample under that rule.
  const expectFiltered = (actual: readonly number[], expected: readonly number[]) => {
    expect(actual).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i++) {
      const observed = actual[i],
        wanted = expected[i];
      assert(observed !== undefined && wanted !== undefined);
      expect(Math.abs(observed - wanted)).toBeLessThanOrEqual(
        Math.max(0.00001, halfFloatSpacing(wanted)),
      );
    }
  };
  try {
    const original = fixed();
    expectFiltered((await run([original])).slice(0, 4), [1, 0.501953125, 0, 1]);
    expect(await run([original], undefined, 1)).toEqual([0, 0, 1, 0]);
    expect(await run([original], undefined, 2)).toEqual([1, 1, 0, 0]);
    expect(await run([original], undefined, 3)).toEqual([0, 0, 0, 0]);
    const bytesBefore = writes.mock.calls.length;
    registry.update(layer, { values: { baseColor: [0.5, 1, 1, 1] } }).unwrap();
    expect(adopted()).toEqual([layer]);
    const numeric = fixed(),
      shared = fixed(b);
    const values = await run([original, numeric, shared]);
    expectFiltered(values, [1, 0.501953125, 0, 1, 0.5, 0.501953125, 0, 1, 0.5, 0.501953125, 0, 1]);
    const bytes = writes.mock.calls
      .slice(bytesBefore)
      .reduce((sum, call) => sum + call[2].byteLength, 0);
    expect(bytes).toBeLessThan(512);
    expect(sources.resolve(worldRenderResources(world), first)).toBe(a);
    expect(sources.resolve(worldRenderResources(world), second)).toBe(b);
    // Terrain layers use maxAnisotropy: 8. Software EWA implementations
    // (Lavapipe, SwiftShader/ANGLE) retain a 1-texel Gaussian footprint even at
    // zero gradient, so the partial writeRange covers the 3x3 neighborhood of
    // texel (2, 2) while leaving the rest of the 8x8 source untouched.
    registry
      .writeRange(texture, {
        origin: { x: 1, y: 1 },
        size: { width: 3, height: 3 },
        data: Uint8Array.from(Array.from({ length: 9 }, () => [0, 255, 0, 255]).flat()),
      })
      .unwrap();
    expect(adopted()).toEqual([texture]);
    const edited = fixed();
    const beforeRangeUpload = writes.mock.calls.length;
    expectFiltered(
      await run([original, numeric, edited]),
      [1, 0.501953125, 0, 1, 0.5, 0.501953125, 0, 1, 0, 1, 0, 1],
    );
    expect(
      writes.mock.calls.slice(beforeRangeUpload).reduce((sum, call) => sum + call[2].byteLength, 0),
    ).toBeLessThan(512);
    registry
      .update(texture, {
        shape: { viewDimension: '2d', extent: { width: 2, height: 8 } },
        data: Uint8Array.from(Array.from({ length: 16 }, () => [0, 0, 255, 255]).flat()),
      })
      .unwrap();
    expect(adopted()).toEqual([texture]);
    const resized = fixed();
    expect((await run([edited, resized])).slice(4)).toEqual([0, 0, 1, 1]);
    // Evict older GPU roots, then replay their retained CPU trees beside the latest version.
    await run([resized]);
    await run([resized]);
    expectFiltered((await run([original, resized])).slice(0, 4), [1, 0.501953125, 0, 1]);
    // Linearize source texels before filtering, including repeated borders.
    registry
      .update(texture, {
        colorSpace: 'srgb',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        data: Uint8Array.from([0, 64, 128, 255].flatMap((value) => [value, value, value, 255])),
      })
      .unwrap();
    adopted();
    const filtered = fixed();
    const average = (0.05126953125 + 0.2158203125 + 1) / 4;
    expectFiltered(await run([filtered], [0.5, 0.5]), [average * 0.5, average, average, 1]);
    expectFiltered(await run([filtered], [0, 0]), [average * 0.5, average, average, 1]);
    registry
      .writeRange(texture, {
        origin: { x: 0, y: 0 },
        size: { width: 1, height: 1 },
        data: new Uint8Array([255, 255, 255, 255]),
      })
      .unwrap();
    adopted();
    const borderEdited = fixed();
    expectFiltered(await run([filtered, borderEdited], [0, 0]), [
      average * 0.5,
      average,
      average,
      1,
      (average + 0.25) * 0.5,
      average + 0.25,
      average + 0.25,
      1,
    ]);
    // The renderer's GPU teardown/reconfigure retains immutable CPU captures.
    await device.queue.onSubmittedWorkDone();
    owner.dispose();
    store.configureGpuDevice(device, undefined, device.caps);
    expectFiltered(await run([original, borderEdited], [0, 0]), [
      1,
      0.501953125,
      0,
      1,
      (average + 0.25) * 0.5,
      average + 0.25,
      average + 0.25,
      1,
    ]);
    expect(sources.resolve(worldRenderResources(world), first)).toBe(a);
    expect(sources.resolve(worldRenderResources(world), second)).toBe(b);
    if (raw !== undefined) expect(await raw.popErrorScope()).toBeNull();
  } finally {
    writes.mockRestore();
    observer.dispose();
    owner.dispose();
    store.destroyAll();
    device.destroyTexture(output);
    device.destroyBuffer(read);
  }
}
