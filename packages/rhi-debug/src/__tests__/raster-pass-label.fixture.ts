import { expect } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  requestReplayBackend,
} from '../index';
import { readbackTexturePixels } from '../readback';
import { ambientGpu, requestRealGpuDevice } from './helpers/real-gpu-device';

export async function verifyRasterPassLabels() {
  const device = await requestRealGpuDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const shader = device.createShaderModule({
    code: `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(p[i], 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(0.25, 128.0 / 255.0, 0.75, 1); }`,
  });
  const texture = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: 0x11 });
  const view = texture.createView({});
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: shader, entryPoint: 'vs', buffers: [] },
    fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const labels = [undefined, '', 'surface.capture', 'surface.capture'];
  const capture = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  for (const label of labels) {
    const encoder = device.createCommandEncoder();
    const descriptor: GPURenderPassDescriptor = {
      ...(label === undefined ? {} : { label }),
      colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
    };
    const pass = encoder.beginRenderPass(descriptor);
    (descriptor as { label?: string }).label = 'changed-after-begin';
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
  }
  await device.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const bytes = (await capture).unwrap().bytes;
  const live = await readbackTexturePixels(device, texture, 1, 1);
  expect([...live]).toEqual([64, 128, 191, 255]);
  texture.destroy();
  (await recorder.dispose()).unwrap();
  device.destroy();

  const tape = decodeTape(bytes).unwrap();
  expect(
    tape.events
      .filter((event) => event.kind === 'beginRenderPass')
      .map((event) => event.desc.label),
  ).toEqual(labels);
  const model = buildFrameModel(tape);
  expect(model.works).toHaveLength(4);
  const target = model.works[3]?.attachments?.colorViewHandleIds[0];
  expect(target).toBeDefined();
  if (target === undefined) throw new Error('missing captured attachment');
  const freshBackend = (await requestReplayBackend(tape, ambientGpu())).unwrap();
  const fresh = freshBackend.device;
  const observed: (string | undefined)[] = [];
  const create = fresh.createCommandEncoder.bind(fresh);
  fresh.createCommandEncoder = (descriptor) => {
    const encoder = create(descriptor);
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (passDescriptor) => {
      observed.push(passDescriptor.label);
      return begin(passDescriptor);
    };
    return encoder;
  };
  const replay = (await openReplay(tape, freshBackend)).unwrap();
  try {
    const replayed = (await replay.readResourceAtWork(target, 3)).unwrap().bytes;
    expect(observed).toEqual(labels);
    expect(equalBytes(replayed, live)).toBe(true);
    return { bytes, live, replayed, labels: labels.map((label) => label ?? null) };
  } finally {
    (await replay.dispose()).unwrap();
    freshBackend.dispose();
  }
}
