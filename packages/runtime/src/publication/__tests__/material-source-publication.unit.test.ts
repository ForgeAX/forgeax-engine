import { AssetRegistry, VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Materials, MeshRenderer } from '@forgeax/engine-render';
import { expect, it, vi } from 'vitest';
import {
  createRenderPublisher,
  decodeRenderPublication,
  type RenderPublicationMetadata,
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
    let accepted: RenderPublicationMetadata | undefined;
    const publish = (time: number) => {
      const staged = publisher.prepare(time, false).unwrap();
      const decoded = decodeRenderPublication(staged.message, accepted).unwrap();
      accepted = decoded.metadata;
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

it.each([
  2, 3, 4,
] as const)('keeps material slots isolated across %i live publications', (depth) => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const targets = new RenderPublicationTargetOwner();
  const publisher = createRenderPublisher(
    world,
    assets,
    { source: 'material-slots', epoch: 1 },
    undefined,
    [],
    targets,
    undefined,
    depth,
  );
  const copy = vi.spyOn(world[worldRead], 'copyArray');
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
    const textured = assets
      .create(Materials.unlit([1, 1, 1, 1], { baseColorTexture: { source: input.value } }))
      .unwrap();
    const plain = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
    const wide = Array.from({ length: 513 }, () => plain);
    const first = world.spawn({ component: MeshRenderer, data: { materials: wide } }).unwrap();
    for (let i = 0; i < 16; i++) {
      world.spawn({ component: MeshRenderer, data: { materials: [plain] } }).unwrap();
    }
    const frames = Array.from({ length: depth }, (_, index) => {
      const present = index % 2 === 0;
      world.set(first, MeshRenderer, { materials: present ? [...wide, textured] : [] }).unwrap();
      copy.mockClear();
      const candidate = publisher.prepare(index, false).unwrap();
      const reads = copy.mock.calls.filter(
        ([, c, field]) => c === MeshRenderer && field === 'materials',
      );
      // Both scans visit the wide entity and all sixteen single-slot entities.
      expect(reads.length).toBeGreaterThanOrEqual(2 * 17);
      expect(new Set(reads.map(([, , , buffer]) => buffer)).size).toBeLessThanOrEqual(2);
      candidate.accept();
      return candidate;
    });
    expect(publisher.inspect().inFlightCount).toBe(depth);
    expect(publisher.prepare(depth, false).ok).toBe(false);
    for (const [index, frame] of frames.entries()) {
      expect(frame.packet.targetSources.map((row) => row.token)).toEqual(
        index % 2 ? [] : [input.value],
      );
      publisher.recycle(frame.packet.revision, [frame.message.record]).unwrap();
    }
    expect(publisher.inspect().inFlightCount).toBe(0);
  } finally {
    copy.mockRestore();
    publisher.dispose();
    targets.dispose();
    assets.dispose();
  }
});

it('does not misread scalar material values as video clip handles when handle 1 is a video', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const publisher = createRenderPublisher(world, assets, {
    source: 'scalar-video-guard',
    epoch: 1,
  });
  const prevVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
  class FakeVideoFrame {
    readonly codedWidth = 2;
    readonly codedHeight = 2;
    readonly displayWidth = 2;
    readonly displayHeight = 2;
    close() {}
  }
  (globalThis as { VideoFrame?: unknown }).VideoFrame = FakeVideoFrame;
  try {
    const clip = assets.create({ kind: 'video', url: 'clip-handle.webm' }).unwrap();
    expect(Number(clip)).toBeGreaterThan(0);
    const getSource = vi.fn(() => new FakeVideoFrame());
    world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, { getSource });

    const scalarMat = assets
      .create(Materials.standard({ roughness: Number(clip), metallic: Number(clip) }))
      .unwrap();
    const scalarEntity = world
      .spawn({ component: MeshRenderer, data: { materials: [scalarMat] } })
      .unwrap();
    const first = publisher.prepare(0, false).unwrap();
    expect(first.packet.videoFrames).toHaveLength(0);
    expect(getSource).not.toHaveBeenCalled();
    first.discard();

    const wrappedVideoMat = assets
      .create(Materials.standard({ baseColorTexture: { texture: clip } }))
      .unwrap();
    world.set(scalarEntity, MeshRenderer, { materials: [wrappedVideoMat] }).unwrap();
    const second = publisher.prepare(1, false).unwrap();
    expect(second.packet.videoFrames).toHaveLength(1);
    expect(second.packet.videoFrames[0]?.clip).toBe(Number(clip));
    second.discard();
  } finally {
    if (prevVideoFrame === undefined) delete (globalThis as { VideoFrame?: unknown }).VideoFrame;
    else (globalThis as { VideoFrame?: unknown }).VideoFrame = prevVideoFrame;
    publisher.dispose();
    assets.dispose();
  }
});
