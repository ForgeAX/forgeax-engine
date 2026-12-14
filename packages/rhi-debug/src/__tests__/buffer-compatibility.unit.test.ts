import { describe, expect, it } from 'vitest';
import { instrumentGpuDevice } from '../recorder';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

function fixture() {
  const device = createStubGpuDevice();
  const debug = instrumentGpuDevice(device);
  debug.arm(1).unwrap();
  return { debug, device };
}

describe('buffer command recording semantics', () => {
  it.each([
    undefined,
    0,
    12,
  ])('records shorthand copy size %s without changing its meaning', (size) => {
    const { debug, device } = fixture();
    const source = device.createBuffer({ size: 16, usage: 4 });
    const destination = device.createBuffer({ size: 32, usage: 8 });
    device.createCommandEncoder().copyBufferToBuffer(source, destination, size);
    const event = debug.getEvents().find((event) => event.kind === 'copyBufferToBuffer');
    expect(event).toMatchObject({ sourceOffset: 0, destinationOffset: 0, size: size ?? 16 });
  });

  it('records the actual source bytes of a typed-element upload', () => {
    const { debug, device } = fixture();
    const data = new Float32Array(new ArrayBuffer(32), 8, 4);
    data.set([11, 22, 33, 44]);
    const buffer = device.createBuffer({ size: 16, usage: 8 });
    device.queue.writeBuffer(buffer, 0, data, 1, 2);
    const event = debug.getEvents().find((event) => event.kind === 'writeBuffer');
    if (event?.kind !== 'writeBuffer') throw new Error('Missing upload event');
    expect(event.size).toBe(8);
    expect(new Uint8Array(debug.getBlobPool().get(event.dataHash) ?? new ArrayBuffer(0))).toEqual(
      new Uint8Array(data.buffer, data.byteOffset + 4, 8),
    );
  });
});
