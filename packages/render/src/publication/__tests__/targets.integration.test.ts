import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { Camera, CameraView, MeshFilter, MeshRenderer, PlanarReflection } from '../../components';
import { createRenderFeatureTextureSource } from '../../features/feature-texture-source';
import type { RenderResult } from '../../render-contract';
import { projectAuxiliaryCamerasForView } from '../../render-system-extract';
import type { RenderTargetDescriptor } from '../../targets/contracts';
import { createRenderPublisher } from '../publisher';
import { decodeRenderPublication, encodeRenderPublication } from '../record';
import { RenderPublicationTargetOwner } from '../targets';

const BUILTIN_CUBE = createPrimitiveMesh('cube').unwrap();

function unwrap<T, E>(result: RenderResult<T, E>): T {
  if (!result.ok) throw result.error;
  return result.value;
}
const descriptor: RenderTargetDescriptor = {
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

it('publishes every display-owned planar target once', () => {
  const assets = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  const world = new World({ assets });
  const source = new RenderPublicationTargetOwner();
  const identity = { source: 'planar-target-publication', epoch: 1 };
  const publisher = createRenderPublisher(world, assets, identity, undefined, [], source);
  const authored = [0, 5].map((x) => {
    const target = unwrap(
      source.authoring.createRenderTarget({ ...descriptor, format: 'rgba8unorm' }),
    );
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [x, 3, 5] } },
        { component: Camera, data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 } },
        { component: CameraView, data: {} },
        {
          component: PlanarReflection,
          data: { target: world.allocSharedRef('RenderTarget', target) },
        },
      )
      .unwrap();
    return { entity, target };
  });
  propagateTransforms(world).unwrap();
  const candidate = publisher.prepare(0).unwrap();
  const packet = structuredClone(candidate.packet);
  candidate.accept();
  expect(packet.metadata.auxiliaryCameras).toHaveLength(2);
  expect(packet.targets).toHaveLength(2);
  const accepted = decodeRenderPublication(encodeRenderPublication(packet)).unwrap();
  for (const item of authored) {
    const display = accepted.metadata.cameras.find(
      (camera) => camera.entityKey === Number(item.entity),
    );
    const captures = projectAuxiliaryCamerasForView(display, accepted.metadata.auxiliaryCameras);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.target).not.toBe(item.target);
    expect(captures[0]?.position[1]).toBe(-3);
    expect(captures[0]?.planarReflection).not.toHaveProperty('target');
  }
  expect(accepted.metadata.auxiliaryCameras[0]?.target).not.toBe(
    accepted.metadata.auxiliaryCameras[1]?.target,
  );
  publisher.dispose();
  source.dispose();
  assets.dispose();
});
