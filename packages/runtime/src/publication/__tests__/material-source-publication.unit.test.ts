import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { Materials, MeshRenderer } from '@forgeax/engine-render';
import { expect, it, vi } from 'vitest';
import {
  createRenderPublisher,
  decodeRenderPublication,
  RenderPublicationTargetOwner,
} from '../record';

it('publishes shared target inputs once, without taking a fixed snapshot for each material slot', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const targets = new RenderPublicationTargetOwner();
  const publisher = createRenderPublisher(
    world,
    assets,
    { source: 'shared-material', epoch: 1 },
    undefined,
    [],
    targets,
  );
  const records = runtimeAssets(assets);
  const snapshot = vi.spyOn(records, 'snapshot');
  try {
    const output = targets.authoring.createRenderTarget({
      shape: '2d',
      width: 32,
      height: 32,
      format: 'rgba8unorm',
      mipLevels: 1,
      sampleCount: 1,
      sampled: true,
      readback: true,
    });
    if (!output.ok) throw output.error;
    const input = targets.authoring.createRenderTargetTextureSource(output.value, {
      aspect: 'color',
      dimension: '2d',
      mipLevel: 0,
    });
    if (!input.ok) throw input.error;
    const material = assets
      .create(Materials.unlit([1, 1, 1, 1], { baseColorTexture: { source: input.value } }))
      .unwrap();
    const plain = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
    const entities = Array.from({ length: 16 }, () =>
      world.spawn({ component: MeshRenderer, data: { materials: [material, material] } }).unwrap(),
    );
    const publish = (time: number) => {
      const staged = publisher.prepare(time, false).unwrap();
      const decoded = decodeRenderPublication(staged.message).unwrap();
      staged.accept();
      publisher.recycle(decoded.revision, [staged.message.record]).unwrap();
      return decoded.targetSources;
    };
    expect(publish(0)).toHaveLength(1);
    snapshot.mockClear();
    const current = publish(1);
    expect(current.map((row) => row.token)).toEqual([input.value]);
    expect(snapshot.mock.calls.filter(([h]) => h === material)).toHaveLength(0);
    for (const e of entities) world.set(e, MeshRenderer, { materials: [plain] }).unwrap();
    expect(publish(2)).toEqual([]);
    const first = entities[0];
    if (first === undefined) throw new Error('missing source');
    world.set(first, MeshRenderer, { materials: [material] }).unwrap();
    expect(publish(3).map((row) => row.token)).toEqual([input.value]);
  } finally {
    snapshot.mockRestore();
    publisher.dispose();
    targets.dispose();
    assets.dispose();
  }
});
