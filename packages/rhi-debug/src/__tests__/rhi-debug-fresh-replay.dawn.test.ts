/// <reference types="@webgpu/types" />

import { describe, expect, it } from 'vitest';
import { decodeTape } from '../protocol/codec';
import { readbackTexturePixels } from '../readback';
import { type DebugGpuRecorder, instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { openReplay } from '../replay/session';
import { requestRealGpuDevice } from './helpers/real-gpu-device';
import { runQuerySetReplayFixture } from './query-set-replay-fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const WIDTH = 32;
const HEIGHT = 32;

function normalizedPixelDelta(left: Uint8Array, right: Uint8Array): number {
  if (left.byteLength !== right.byteLength || left.byteLength === 0) return 1;
  let total = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    total += Math.abs((left[index] ?? 0) - (right[index] ?? 0));
  }
  return total / (left.byteLength * 255);
}

const VERTEX_SHADER = `
@vertex
fn main(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(vec2<f32>(0.0, 0.7), vec2<f32>(-0.7, -0.7), vec2<f32>(0.7, -0.7));
  return vec4<f32>(positions[vertexIndex], 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
@fragment
fn main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 0.8, 0.2, 1.0);
}`;

async function makeRecording(): Promise<{
  readonly recorder: DebugGpuRecorder;
  readonly device: GPUDevice;
  readonly texture: GPUTexture;
}> {
  const device = await requestRealGpuDevice();
  const recorder = instrumentGpuDevice(device);
  const armed = recorder.arm(1);
  expect(armed.ok).toBe(true);
  if (!armed.ok) throw new Error(armed.error.hint);

  const texture = device.createTexture({
    size: { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: 0x11,
  });
  const view = texture.createView({});
  const vertex = device.createShaderModule({ code: VERTEX_SHADER });
  const fragment = device.createShaderModule({ code: FRAGMENT_SHADER });
  const bindGroupLayout = device.createBindGroupLayout({ entries: [] });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
  const pipeline = device.createRenderPipeline({
    layout: pipelineLayout,
    vertex: { module: vertex, entryPoint: 'main', buffers: [] },
    fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const encoder = device.createCommandEncoder({});
  encoder.pushDebugGroup('frame');
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.pushDebugGroup('outer');
  pass.pushDebugGroup('inner');
  pass.draw(3, 1, 0, 0);
  pass.popDebugGroup();
  pass.popDebugGroup();
  pass.end();
  encoder.popDebugGroup();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  return { recorder, device, texture };
}

describe.skipIf(SKIP_DAWN)('RHI debug v7 fresh-device evidence', () => {
  it('records, encodes, strictly decodes, and replays pixels through nested debug groups on a fresh Dawn device', async () => {
    const recording = await makeRecording();
    const baseline = await readbackTexturePixels(
      recording.device,
      recording.texture,
      WIDTH,
      HEIGHT,
    );
    recording.recorder.onFrameEnd();
    const assembled = assembleTape(recording.recorder);
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) throw new Error(assembled.error.hint);
    recording.texture.destroy();
    recording.device.destroy();
    const decoded = decodeTape(assembled.value.bytes);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error(decoded.error.hint);
    expect(decoded.value.header.formatVersion).toBe(7);
    expect(decoded.value.events.some((event) => event.kind === 'draw')).toBe(true);

    const replayDevice = await requestRealGpuDevice();
    try {
      const session = await openReplay(decoded.value, replayDevice);
      expect(session.ok).toBe(true);
      if (!session.ok) throw new Error(session.error.hint);
      const inspection = await session.value.inspectWork(0, ['pixels']);
      expect(
        inspection.ok,
        inspection.ok
          ? undefined
          : `${inspection.error.code}: ${JSON.stringify(inspection.error.detail)}`,
      ).toBe(true);
      if (!inspection.ok) throw new Error(inspection.error.hint);
      const replayPixels = inspection.value.attachment?.bytes;
      expect(replayPixels).toBeDefined();
      if (replayPixels === undefined)
        throw new Error('fresh replay did not return attachment bytes');
      expect(inspection.value.attachment?.provenance.selectedWorkIndex).toBe(0);
      expect(inspection.value.attachment?.provenance.resourceId).toBeDefined();
      expect(normalizedPixelDelta(baseline, replayPixels)).toBeLessThanOrEqual(0.01);
      expect((await session.value.dispose()).ok).toBe(true);
    } finally {
      replayDevice.destroy();
    }
  }, 60_000);

  it('captures and replays an occlusion QuerySet with an eight-byte readback', async () => {
    const device = await requestRealGpuDevice();
    const recorder = instrumentGpuDevice(device);
    const armed = recorder.arm(1);
    expect(armed.ok).toBe(true);
    if (!armed.ok) throw new Error(armed.error.hint);
    const evidence = await runQuerySetReplayFixture({
      runner: 'dawn',
      device,
      finishCapture: async () => {
        recorder.onFrameEnd();
        const assembled = assembleTape(recorder);
        if (!assembled.ok) throw new Error(assembled.error.hint);
        return assembled.value;
      },
      createFreshDevice: () => requestRealGpuDevice(),
    });
    device.destroy();
    expect(evidence, JSON.stringify(evidence.errorReceipts)).toMatchObject({
      status: 'available',
      tapeFormatVersion: 7,
      resolveDestinationOffset: 256,
      originalQueryValues: expect.arrayContaining([expect.any(String), '0']),
      originalResultHalfWords: [15360, 0, 0, 15360, 0, 0, 0, 15360],
      freshQueryValues: ['1', '0'],
      errorReceipts: [],
      deviceLost: null,
    });
    expect(evidence.originalQueryValues[0]).not.toBe('0');
    expect(evidence.originalColorBytes.some((byte) => byte > 0)).toBe(true);
    expect(evidence.eventKinds).toEqual(
      expect.arrayContaining([
        'createQuerySet',
        'beginRenderPass',
        'beginOcclusionQuery',
        'endOcclusionQuery',
        'resolveQuerySet',
        'submit',
        'destroyQuerySet',
      ]),
    );
    expect(evidence.querySetHandleId).toBeDefined();
    expect(evidence.resolveDestinationHandleId).toBeDefined();
  }, 60_000);
});
