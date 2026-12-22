import { expect } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  readbackTexturePixels,
  requestReplayBackend,
} from '../index';
import { ambientGpu, requestRealGpuDevice } from './helpers/real-gpu-device';

export async function verifyIntegerReadback(
  format: 'r32uint' | 'rg32uint' = 'r32uint',
  liveWidths: readonly number[] = [],
) {
  const width = Math.max(3, ...liveWidths);
  const channels = format === 'rg32uint' ? 2 : 1;
  const device = await requestRealGpuDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const shader = device.createShaderModule({
    code: `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
      let p = array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
      return vec4f(p[i],0,1);
    }
    @fragment fn fs(@builtin(position) p:vec4f)->@location(0) ${channels === 2 ? 'vec2u' : 'u32'} {
      let values = array<u32,3>(0x5912296bu,0xffabcdefu,0xffffffffu);
      let value = values[u32(p.x) % 3u] ^ (u32(p.x) / 3u * (1u + u32(p.y)));
      return ${channels === 2 ? 'vec2u(value, ~value)' : 'value'};
    }`,
  });
  const texture = device.createTexture({
    size: { width, height: 2, depthOrArrayLayers: 1 },
    format,
    usage: liveWidths.length === 0 ? 0x10 : 0x11,
  });
  const view = texture.createView({});
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: shader, entryPoint: 'vs', buffers: [] },
    fragment: { module: shader, entryPoint: 'fs', targets: [{ format }] },
  });
  const capture = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  const encoder = device.createCommandEncoder({});
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.draw(3);
  pass.end();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const tape = decodeTape((await capture).unwrap().bytes).unwrap();
  const work = buildFrameModel(tape).works[0];
  if (work?.attachments?.colorViewHandleIds[0] === undefined)
    throw new Error('missing integer output work');
  const resourceId = work.attachments.colorViewHandleIds[0];
  const freshBackend = (await requestReplayBackend(tape, ambientGpu())).unwrap();
  const replay = (await openReplay(tape, freshBackend)).unwrap();
  try {
    const result = await replay.readResourceAtWork(resourceId, work.workIndex);
    expect(result.ok, JSON.stringify(result.ok ? {} : result.error)).toBe(true);
    const read = result.unwrap();
    expect(read).toMatchObject({
      format,
      width,
      height: 2,
      provenance: { selectedWorkIndex: 0 },
    });
    const expected: number[] = [];
    const values = [0x5912296b, 0xffabcdef, 0xffffffff] as const;
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < width; x++) {
        const value = values[(x % 3) as 0 | 1 | 2] ^ (Math.floor(x / 3) * (1 + y));
        expected.push(value >>> 0);
        if (channels === 2) expected.push(~value >>> 0);
      }
    }
    expect([...new Uint32Array(read.bytes.buffer, read.bytes.byteOffset, expected.length)]).toEqual(
      expected,
    );
    const stride = width * channels * 4;
    for (const columns of liveWidths) {
      const live = await readbackTexturePixels(device, texture, columns, 2);
      const rowBytes = columns * channels * 4;
      expect(live.byteLength).toBe(2 * rowBytes);
      for (let y = 0; y < 2; y++) {
        expect(
          equalBytes(
            live.subarray(y * rowBytes, (y + 1) * rowBytes),
            read.bytes.subarray(y * stride, y * stride + rowBytes),
          ),
        ).toBe(true);
      }
    }
    const inspected = (await replay.inspectWork(0, ['pixels'])).unwrap();
    expect(equalBytes(inspected.attachment?.bytes, read.bytes)).toBe(true);
  } finally {
    (await replay.dispose()).unwrap();
    (await recorder.dispose()).unwrap();
    freshBackend.dispose();
    texture.destroy();
    device.destroy();
  }
}
