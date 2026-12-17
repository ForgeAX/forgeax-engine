import { expect } from 'vitest';
import { buildFrameModel } from '../frame-model';
import { decodeTape } from '../protocol/codec';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { requestReplayBackend } from '../replay/gpu';
import { openReplay } from '../replay/session';
import { ambientGpu, requestRealGpuDevice } from './helpers/real-gpu-device';

const vertex = `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[i],0,1);
}`;
const fragment = '@fragment fn fs()->@location(0) vec4f {return vec4f(1,.25,.125,1);}';

export async function verifyPreparedPipelineCapture() {
  const device = await requestRealGpuDevice();
  const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
  try {
    const bundle = await (async () => {
      const vs = device.createShaderModule({ code: vertex });
      const fs = device.createShaderModule({ code: fragment });
      const pipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: vs, entryPoint: 'vs', buffers: [] },
        fragment: { module: fs, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
        primitive: { topology: 'triangle-list' },
      });
      const bundleEncoder = device.createRenderBundleEncoder({ colorFormats: ['rgba8unorm'] });
      bundleEncoder.setPipeline(pipeline);
      bundleEncoder.draw(3);
      return bundleEncoder.finish();
    })();
    const texture = device.createTexture({
      size: { width: 128, height: 128 },
      format: 'rgba8unorm',
      usage: 0x11,
    });
    const view = texture.createView({});
    let capture: ReturnType<typeof attachment.captureFrame> | undefined;
    let completed = 0;
    for (let frame = 0; frame < 60; frame++) {
      if (frame === 59) capture = attachment.captureFrame();
      (await attachment.frameBoundary()).unwrap();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        label: 'prepared-pipeline-capture',
        colorAttachments: [
          { view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
        ],
      });
      pass.executeBundles([bundle]);
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      completed++;
      (await attachment.frameBoundary()).unwrap();
    }
    expect(completed).toBe(60);
    if (capture === undefined) throw new Error('Missing steady capture');
    const encoded = (await capture).unwrap();
    const tape = decodeTape(encoded.bytes).unwrap();
    const model = buildFrameModel(tape);
    expect(model.works).toHaveLength(1);
    expect(model.works[0]?.pipeline.status).toBe('available');
    const freshBackend = (await requestReplayBackend(tape, ambientGpu())).unwrap();
    const session = (await openReplay(tape, freshBackend)).unwrap();
    try {
      const observed = (await session.inspectWork(0, ['pixels'])).unwrap();
      const pixels = observed.attachment?.bytes;
      if (pixels === undefined) throw new Error('Fresh replay did not produce target pixels');
      const center = (64 * 128 + 64) * 4;
      expect([...pixels.subarray(center, center + 4)]).toEqual([255, 64, 32, 255]);
      const timing = (await session.timePasses()).unwrap();
      expect(timing.passes).toHaveLength(1);
      expect(timing.passes[0]?.label).toBe('prepared-pipeline-capture');
      expect(timing.passes[0]?.workIndices).toEqual([0]);
      const duration = timing.passes[0]?.gpuNanoseconds;
      expect(typeof duration).toBe('number');
      expect(duration).toBeGreaterThanOrEqual(0);
      return {
        completed,
        tapeBytes: encoded.byteLength,
        centerPixel: [...pixels.subarray(center, center + 4)],
        timing,
      };
    } finally {
      await session.dispose();
      freshBackend.dispose();
      texture.destroy();
    }
  } finally {
    (await attachment.dispose()).unwrap();
    device.destroy();
  }
}
