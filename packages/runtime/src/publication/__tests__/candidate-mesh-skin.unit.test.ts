import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { captureCandidateSkinGuard, type SkinBindingInput } from '../candidate-skin-binding';
import { captureMeshPipelinePreparation } from '../prepared-mesh-source';

function fixture() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const plain = createBoxGeometry(1, 1, 1).unwrap();
  const count = (plain.attributes.position as Float32Array).length / 3;
  const attributes = {
    ...plain.attributes,
    skinIndex: new Uint16Array(count * 4),
    skinWeight: Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
  };
  const mesh = {
    ...plain,
    attributes,
    vertices: packInterleavedVertexAttributes(attributes, count).unwrap().vertices,
  };
  const handle = assets.create(mesh).unwrap();
  const joint = world
    .spawn(
      { component: Transform, data: {} },
      { component: GlobalTransform, data: { world: identity } },
    )
    .unwrap();
  const entity = world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: handle } },
      { component: MeshRenderer, data: { materials: [] } },
    )
    .unwrap();
  const skeleton = assets
    .create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity })
    .unwrap();
  function bind() {
    world.addComponent(entity, { component: Skin, data: { skeleton, joints: [joint] } }).unwrap();
  }
  const capture = () =>
    captureMeshPipelinePreparation({
      world,
      entity,
      meshHandle: handle,
      mesh,
      assets,
      capabilities: { backendKind: 'webgpu', storageBuffer: true } as Parameters<
        typeof captureMeshPipelinePreparation
      >[0]['capabilities'],
    });
  return { world, entity, bind, capture, joint, skeleton, assets };
}

it('keeps the actual palette in a skinned candidate and guards the joint lifetime', () => {
  const { world, entity, bind, capture, joint, skeleton, assets } = fixture();
  try {
    expect(capture().unwrap().template.snapshot.skinBinding).toBeUndefined();
    bind();
    const value = capture().unwrap().template.snapshot.skinBinding as SkinBindingInput | undefined;
    expect(value).toMatchObject({ skeleton, joints: [joint] });
    const guard = captureCandidateSkinGuard(world, entity, value);
    try {
      expect(guard?.isCurrent()).toBe(true);
      world.despawn(joint).unwrap();
      expect(guard?.isCurrent()).toBe(false);
      expect(capture().ok).toBe(false);
    } finally {
      guard?.release();
    }
  } finally {
    assets.dispose();
  }
});
