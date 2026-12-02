import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import * as webgpu from '@forgeax/engine-rhi-webgpu';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MaterialAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { publishRuntimeAssets } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createMaterialPackCooker } from '../../../shader-compiler/src/material/pack-cooker';
import { constructRuntimeRendererHost } from '../renderer-host';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { shadowTestManifestUrl } from './shadow-test-manifest.fixture';

function shader(name: string, useDepth: boolean) {
  return `#define_import_path filters::${name}
#import forgeax_view::common::{view}
#import forgeax_material::parameters::{material}
@group(0) @binding(1) var image: texture_2d<f32>;
${useDepth ? '@group(0) @binding(2) var depth: texture_depth_2d;' : ''}
@group(0) @binding(3) var<uniform> inputs: vec4<f32>;
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let uv = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let xy = vec2<i32>(position.xy);
  let color = textureLoad(image, xy, 0);
  let amount = clamp(material.strength + inputs.x + view.cameraPos.x, 0.0, 1.0);
  ${useDepth ? 'let lit = select(0.0, amount, textureLoad(depth, xy, 0) > 0.0); return vec4<f32>(lit, color.g, color.b, color.a);' : 'return vec4<f32>(mix(color.rgb, color.grb, amount), color.a);'}
}`;
}

it('cooks color-only and depth filters, draws them in camera order and removes the chain', {
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-camera-filters-'));
  const target = offscreenCanvas(32);
  const host = await constructRuntimeRendererHost(
    target.canvas,
    { rhi: webgpu },
    { shaderManifestUrl: await shadowTestManifestUrl() },
  );
  if (!host.ok) throw host.error;
  const { assets, renderer } = host.value;
  try {
    const packageId = definePackageId('019fca53-7400-7000-8000-000000000453');
    const names = ['swap', 'mask'] as const;
    for (const name of names)
      await writeFile(join(root, `${name}.wgsl`), shader(name, name === 'mask'));
    const cook = createMaterialPackCooker([root], { profile: 'webgpu-storage' });
    const rows = [];
    for (const name of names) {
      const guid = AssetGuid.format(AssetGuid.derive(packageId, name));
      const source = Materials.postProcess({
        module: `filters::${name}`,
        reads: name === 'mask' ? ['color', 'depth'] : ['color'],
        parameters: [{ name: 'strength', type: 'f32', default: 1 }],
      });
      const result = await cook.cook({ guid, source });
      rows.push({ guid, asset: result.payload as MaterialAsset });
    }
    publishRuntimeAssets(assets, rows);
    const [swap, mask] = await Promise.all(
      rows.map(async (row) => (await assets.load(row.guid, 'material')).unwrap()),
    );
    if (!swap || !mask) throw new Error('Expected both material handles');
    const world = new World({ assets });
    const registry = testAssets(world);
    const mesh = registry.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
    const grey = registry.create(Materials.unlit([0.12, 0.12, 0.12, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [grey] } },
      )
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        { component: Camera, data: { fov: 0.8, aspect: 1, near: 0.1, far: 100 } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const lease = attached.value;
    const sample = async (effects: (typeof swap)[]) => {
      world.set(camera, Camera, { postEffects: effects }).unwrap();
      await drawReadyFrame(renderer, { source: lease });
      const canvas = target.canvas.getContext();
      const config = canvas.getConfiguration();
      if (!config) throw new Error('Missing output texture');
      const device = config.device;
      const buffer = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture: canvas.getCurrentTexture(), origin: [16, 16, 0] },
          { buffer, bytesPerRow: 256 },
          [1, 1, 1],
        );
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const pixel = new Uint8Array(buffer.getMappedRange()).slice(0, 4);
        return config.format === 'bgra8unorm'
          ? [pixel[2], pixel[1], pixel[0]]
          : [...pixel.slice(0, 3)];
      } finally {
        buffer.destroy();
      }
    };
    const baseline = await sample([]);
    const a = await sample([swap, mask]);
    const b = await sample([mask, swap]);
    expect(a[0]).toBeGreaterThan(200);
    expect(b[1]).toBeGreaterThan(200);
    expect(Number(a[0]) - Number(b[0])).toBeGreaterThan(80);
    expect(await sample([mask])).toEqual(a);
    expect(await sample([])).toEqual(baseline);
  } finally {
    await renderer.dispose();
    target.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
