/// <reference types="@webgpu/types" />

import { describe, expect, it } from 'vitest';
import { buildFrameModel } from '../frame-model';
import { decodeTape } from '../protocol/codec';
import type { Tape } from '../protocol/types';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { openReplay } from '../replay/session';
import { requestRealGpuDevice } from './helpers/real-gpu-device';
import { verifyPreparedPipelineCapture } from './pipeline-library-capture.fixture';
import { runQuerySetReplayFixture } from './query-set-replay-fixture';

const GPU_AVAILABLE = typeof navigator !== 'undefined' && navigator.gpu !== undefined;
const SIZE = 64;

const VERTEX_SHADER = /* wgsl */ `
@vertex
fn main(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-0.8, -0.8),
    vec2<f32>(0.8, -0.8),
    vec2<f32>(0.0, 0.8),
  );
  return vec4<f32>(positions[vertexIndex], 0.0, 1.0);
}`;

const FRAGMENT_SHADER = /* wgsl */ `
@group(0) @binding(0) var sourceTexture: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;

@fragment
fn main() -> @location(0) vec4<f32> {
  return textureSample(sourceTexture, sourceSampler, vec2<f32>(0.5, 0.5));
}`;

function must<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
  label: string,
): T {
  if (result.ok) return result.value;
  const error = result.error as {
    readonly code?: unknown;
    readonly hint?: unknown;
    readonly detail?: unknown;
  };
  throw new Error(
    `${label}: ${String(error.code ?? 'unknown')} ${String(error.hint ?? '')} ${JSON.stringify(error.detail ?? null)}`,
  );
}

async function captureBrowserTape(): Promise<Tape> {
  const device = await requestRealGpuDevice();
  const attachment = must(await attachGpuDeviceRecorder(device), 'attachGpuDeviceRecorder');
  const capture = attachment.captureFrame();
  must(await attachment.frameBoundary(), 'capture snapshot boundary');

  const renderTarget = device.createTexture({
    size: { width: SIZE, height: SIZE, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: 0x11,
  });
  const renderTargetView = renderTarget.createView({});
  const sourceTexture = device.createTexture({
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: 0x06,
  });
  const sourceView = sourceTexture.createView({});
  const sampler = device.createSampler({});
  const vertex = device.createShaderModule({ code: VERTEX_SHADER });
  const fragment = device.createShaderModule({ code: FRAGMENT_SHADER });
  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: 0x02, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 1, visibility: 0x02, sampler: { type: 'filtering' } },
    ],
  });
  const bindGroup = device.createBindGroup({
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: sourceView },
      { binding: 1, resource: sampler },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
  const pipeline = device.createRenderPipeline({
    layout: pipelineLayout,
    vertex: { module: vertex, entryPoint: 'main', buffers: [] },
    fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });

  const textureData = new Uint8Array([255, 32, 16, 255]);
  device.queue.writeTexture(
    { texture: sourceTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    textureData,
    { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
    { width: 1, height: 1, depthOrArrayLayers: 1 },
  );
  const encoder = device.createCommandEncoder({});
  encoder.pushDebugGroup('frame');
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: renderTargetView,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup, []);
  pass.pushDebugGroup('outer');
  pass.pushDebugGroup('inner');
  pass.draw(3, 1, 0, 0);
  pass.popDebugGroup();
  pass.popDebugGroup();
  pass.end();
  encoder.popDebugGroup();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  must(await attachment.frameBoundary(), 'capture recording boundary');
  const encoded = must(await capture, 'capture frame');
  const decoded = must(decodeTape(encoded.bytes), 'strict v7 decode');
  renderTarget.destroy();
  sourceTexture.destroy();
  await attachment.dispose();
  device.destroy();
  return decoded;
}

function hasVisibleRgb(pixels: Uint8Array): boolean {
  for (let index = 0; index < pixels.length; index += 4) {
    if ((pixels[index] ?? 0) > 4 || (pixels[index + 1] ?? 0) > 4 || (pixels[index + 2] ?? 0) > 4) {
      return true;
    }
  }
  return false;
}

describe.skipIf(!GPU_AVAILABLE)('M4 browser capture and replay gate', () => {
  it('captures one raw v7 tape, indexes binding/work state, replays it on a fresh device, and reads a lit RT', async () => {
    const tape = await captureBrowserTape();
    const model = buildFrameModel(tape);
    expect(tape.header.formatVersion).toBe(7);
    expect(tape.events.length).toBeGreaterThan(0);
    expect(model.works.some((work) => work.kind === 'draw' || work.kind === 'drawIndexed')).toBe(
      true,
    );
    expect(tape.events.some((event) => event.kind === 'setBindGroup')).toBe(true);
    expect(model.works.length).toBeGreaterThan(0);

    const freshDevice = await requestRealGpuDevice();
    try {
      const session = must(await openReplay(tape, freshDevice), 'open fresh replay session');
      const work = must(
        await session.inspectWork(0, ['bindings', 'pixels']),
        'inspect work index 0',
      );
      expect(work.workIndex).toBe(0);
      expect(work.passIndex).toBeGreaterThanOrEqual(0);
      expect(work.attachment?.kind).toBe('texture');
      expect(work.attachment?.width).toBe(SIZE);
      expect(work.attachment?.height).toBe(SIZE);
      expect(work.attachment?.provenance.selectedWorkIndex).toBe(0);
      expect(work.attachment?.provenance.resourceId).toBeDefined();
      expect(work.attachment?.provenance.subresource).toBeNull();
      expect(hasVisibleRgb(work.attachment?.bytes ?? new Uint8Array())).toBe(true);
      await session.dispose();
    } finally {
      freshDevice.destroy();
    }
  }, 60_000);

  it('makes a missing texture binding fail the fresh replay path', async () => {
    const tape = await captureBrowserTape();
    const falsifiedEvents = tape.events.map((event) =>
      event.kind === 'setBindGroup'
        ? { ...event, bindGroupHandleId: 'binding:falsified-texture' }
        : event,
    );
    expect(falsifiedEvents.some((event) => event.kind === 'setBindGroup')).toBe(true);
    const falsifiedTape: Tape = {
      ...tape,
      header: { ...tape.header, eventCount: falsifiedEvents.length },
      events: falsifiedEvents,
    };
    const device = await requestRealGpuDevice();
    try {
      const replay = await openReplay(falsifiedTape, device);
      if (replay.ok) {
        const result = await replay.value.inspectWork(0, ['pixels']);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBeDefined();
        await replay.value.dispose();
      } else {
        expect(replay.error.code).toBeDefined();
      }
    } finally {
      device.destroy();
    }
  }, 60_000);

  it('captures and replays an occlusion QuerySet with an eight-byte readback', async () => {
    const device = await requestRealGpuDevice();
    const attachment = must(
      await attachGpuDeviceRecorder(device),
      'attachGpuDeviceRecorder query set',
    );
    const capture = attachment.captureFrame();
    must(await attachment.frameBoundary(), 'query set capture snapshot boundary');
    const evidence = await runQuerySetReplayFixture({
      runner: 'browser',
      device,
      finishCapture: async () => {
        must(await attachment.frameBoundary(), 'query set capture recording boundary');
        return must(await capture, 'query set capture frame');
      },
      createFreshDevice: () => requestRealGpuDevice(),
    });
    await attachment.dispose();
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

it('keeps native pipeline warmup, 60 completed frames, capture, replay pixels and GPU timing through the recorder', {
  timeout: 60_000,
}, async () => {
  await verifyPreparedPipelineCapture();
});
