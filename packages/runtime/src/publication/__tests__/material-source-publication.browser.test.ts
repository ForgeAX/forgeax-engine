import { AssetRegistry, VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { Materials, MeshRenderer } from '@forgeax/engine-render';
import { expect, it } from 'vitest';
import { createRenderPublisher } from '../record';

it('shares material discovery while sampling and retiring video frames per entity', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const publisher = createRenderPublisher(world, assets, { source: 'per-entity-video', epoch: 1 });
  const frame = (timestamp: number) =>
    new VideoFrame(Uint8Array.of(255, 0, 0, 255), {
      format: 'RGBA',
      codedWidth: 1,
      codedHeight: 1,
      timestamp,
    });
  const leftFrame = frame(11);
  const rightFrame = frame(22);
  try {
    const clip = assets.create({ kind: 'video', url: 'shared.webm' }).unwrap();
    const material = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: clip },
        }),
      )
      .unwrap();
    const spawn = () =>
      world.spawn({ component: MeshRenderer, data: { materials: [material, material] } }).unwrap();
    const left = spawn();
    const right = spawn();
    let swapped = false;
    world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, {
      getSource: (entity, handle) => {
        expect(handle).toBe(clip);
        return (entity === left) !== swapped ? leftFrame : rightFrame;
      },
    });
    const first = publisher.prepare(0, false).unwrap();
    const samples = (candidate: typeof first) =>
      new Map(candidate.packet.videoFrames.map((row) => [row.entity, row.frame.timestamp]));
    expect(first.packet.videoFrames).toHaveLength(2);
    expect(samples(first)).toEqual(
      new Map([
        [left, 11],
        [right, 22],
      ]),
    );
    first.discard();
    expect(first.packet.videoFrames.map((row) => row.frame.displayWidth)).toEqual([0, 0]);
    swapped = true;
    const next = publisher.prepare(1, false).unwrap();
    expect(next.packet.videoFrames).toHaveLength(2);
    expect(samples(next)).toEqual(
      new Map([
        [left, 22],
        [right, 11],
      ]),
    );
    next.accept();
    expect(next.packet.videoFrames.map((row) => row.frame.displayWidth)).toEqual([0, 0]);
    expect([leftFrame.displayWidth, rightFrame.displayWidth]).toEqual([1, 1]);
    publisher.recycle(next.packet.revision, [next.message.record]).unwrap();
  } finally {
    leftFrame.close();
    rightFrame.close();
    publisher.dispose();
    assets.dispose();
  }
});
