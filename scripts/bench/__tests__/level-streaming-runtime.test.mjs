import { describe, expect, it } from 'vitest';

import { observeDevice } from '../level-streaming-runtime.mjs';

function fakeDevice() {
  const resource = () => ({ destroy() {}, createView: () => ({}) });
  return {
    createBuffer: () => resource(),
    createTexture: () => resource(),
    createBindGroup: () => ({}),
    queue: { writeTexture() {} },
  };
}

describe('Level-lifecycle bench device observation', () => {
  it('counts live buffer and texture bytes until destroy and marks presentation views', () => {
    const device = fakeDevice();
    const events = [];
    const surfaces = new WeakSet();
    const observation = observeDevice(device, events, () => 'phase-a', surfaces);

    const buffer = device.createBuffer({ size: 256, label: 'b' });
    const texture = device.createTexture({ size: [4, 4], format: 'rgba8unorm' });
    const surface = device.createTexture({ size: [2, 2], format: 'bgra8unorm' });
    surfaces.add(surface);
    device.createBindGroup({ label: 'g' });
    texture.createView();
    surface.createView();
    device.queue.writeTexture();

    expect(observation.snapshot()).toEqual({ logicalBytes: 256 + 64 + 16, resources: 3 });
    expect(events.map((event) => [event.kind, event.phase, event.presentationSurface])).toEqual([
      ['createBuffer', 'phase-a', undefined],
      ['createTexture', 'phase-a', undefined],
      ['createTexture', 'phase-a', undefined],
      ['createBindGroup', 'phase-a', undefined],
      ['createTextureView', 'phase-a', undefined],
      ['createTextureView', 'phase-a', true],
      ['textureUpload', 'phase-a', undefined],
    ]);

    buffer.destroy();
    buffer.destroy();
    expect(observation.snapshot()).toEqual({ logicalBytes: 64 + 16, resources: 2 });

    observation.close();
    device.createBuffer({ size: 8 });
    expect(events).toHaveLength(7);
  });
});
