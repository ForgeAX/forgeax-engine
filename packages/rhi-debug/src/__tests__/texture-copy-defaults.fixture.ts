import { assert, expect } from 'vitest';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  requestReplayBackend,
} from '../index';
import { ambientGpu, requestRealGpuDevice } from './helpers/real-gpu-device';

/** Omitted layout fields must stay omitted through both texture copy directions. */
export async function verifyTextureCopyDefaults(height: number) {
  const device = await requestRealGpuDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const captured = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  const size = height * 256;
  const source = device.createBuffer({ size, usage: 12 });
  const output = device.createBuffer({ size, usage: 140 });
  const texture = device.createTexture({
    size: { width: 1, height },
    format: 'r32uint',
    usage: 3,
  });
  let freshBackend: Awaited<ReturnType<typeof requestReplayBackend>> | undefined;
  try {
    const seed = new Uint32Array(size / 4);
    seed[0] = 37;
    if (height > 1) seed[64] = 91;
    device.queue.writeBuffer(source, 0, seed);
    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 4, buffer: { type: 'storage' } }],
    });
    const group = device.createBindGroup({
      layout,
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const module = device.createShaderModule({
      code: `
      @group(0) @binding(0) var<storage, read_write> values: array<u32>;
      @compute @workgroup_size(1) fn main() {
        values[0] += 10u;
        if (arrayLength(&values) > 64u) { values[64] += 10u; }
      }`,
    });
    const pipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: 'main' },
    });
    const encoder = device.createCommandEncoder({});
    const layoutFields = height === 1 ? {} : { bytesPerRow: 256 };
    encoder.copyBufferToTexture(
      { buffer: source, ...layoutFields },
      { texture },
      { width: 1, height },
    );
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: output, ...layoutFields },
      { width: 1, height },
    );
    const pass = encoder.beginComputePass({});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const live = await read(device, output, size);
    expect(new Uint32Array(live.buffer)[0]).toBe(47);
    if (height > 1) expect(new Uint32Array(live.buffer)[64]).toBe(101);
    (await recorder.frameBoundary()).unwrap();
    const tape = decodeTape((await captured).unwrap().bytes).unwrap();
    const work = buildFrameModel(tape).works[0];
    const resource = work?.bindings[0]?.resourceId;
    assert(work && resource);
    source.destroy();
    output.destroy();
    texture.destroy();
    freshBackend = await requestReplayBackend(tape, ambientGpu());
    const replay = (await openReplay(tape, freshBackend.unwrap())).unwrap();
    try {
      const replayed = (await replay.readResourceAtWork(resource, work.workIndex)).unwrap();
      expect(Array.from(replayed.bytes)).toEqual(Array.from(live));
    } finally {
      (await replay.dispose()).unwrap();
    }
  } finally {
    (await recorder.dispose()).unwrap();
    if (freshBackend?.ok) freshBackend.value.dispose();
    device.destroy();
  }
}

async function read(device: GPUDevice, source: GPUBuffer, size: number) {
  const buffer = device.createBuffer({ size, usage: 9 });
  try {
    const encoder = device.createCommandEncoder({});
    encoder.copyBufferToBuffer(source, 0, buffer, 0, size);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(1);
    const bytes = new Uint8Array(buffer.getMappedRange()).slice();
    buffer.unmap();
    return bytes;
  } finally {
    buffer.destroy();
  }
}
