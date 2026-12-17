import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Transform } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { MeshFilter, MeshRenderer } from '../../components';
import { createRenderFeatureTextureSource } from '../../features/feature-texture-source';
import type { RenderResult } from '../../render-contract';
import type { RenderTargetDescriptor } from '../../targets/contracts';
import { createRenderPublisher } from '../publisher';
import { decodeRenderPublication, encodeRenderPublication } from '../record';

const BUILTIN_CUBE = createPrimitiveMesh('cube').unwrap();

function _unwrap<T, E>(result: RenderResult<T, E>): T {
  if (!result.ok) throw result.error;
  return result.value;
}
const _descriptor: RenderTargetDescriptor = {
  shape: '2d',
  width: 32,
  height: 32,
  format: 'rgba8unorm-srgb',
  mipLevels: 1,
  sampleCount: 1,
  sampled: true,
  readback: false,
};

it('retains a renderer feature texture on a material across Worker publication', () => {
  const assets = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  const world = new World({ assets });
  const identity = { source: 'feature-texture-publication', epoch: 1 };
  const publisher = createRenderPublisher(world, assets, identity);
  const source = createRenderFeatureTextureSource('game.water', 'foam');
  try {
    const mesh = assets.create(BUILTIN_CUBE).unwrap();
    const material = assets
      .create({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::default-standard-pbr' } }],
        values: { baseColorTexture: { source } },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    world.update(0).unwrap();
    const candidate = publisher.prepare(0).unwrap();
    const packet = structuredClone(candidate.packet);
    candidate.accept();
    const decoded = decodeRenderPublication(encodeRenderPublication(packet)).unwrap();
    const bound = decoded.materials
      .find((row) => row.value.textureSources?.has('baseColorTexture'))
      ?.value.textureSources?.get('baseColorTexture');
    expect(bound).toEqual(source);
  } finally {
    publisher.dispose();
    assets.dispose();
  }
});
