/// <reference types="@webgpu/types" />

import { describe, expect, it, vi } from 'vitest';
import { buildFrameModel } from '../frame-model';
import { imageStats, readbackImage } from '../image';
import { decodeTape } from '../protocol/codec';
import type { Tape } from '../protocol/types';
import { instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { type BatchReadRequest, bindingReadRequest, openReplay } from '../replay/session';
import { requestRealGpuAdapter, requestRealGpuDevice } from './helpers/real-gpu-device';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const SIZE = 64;
const COUNTERS = 16;

const VERTEX_SHADER = `
@vertex
fn main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 9>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(0.0, -1.0), vec2<f32>(-1.0, 0.0),
    vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0),
    vec2<f32>(-1.0, 1.0), vec2<f32>(-1.0, 0.0), vec2<f32>(0.0, 1.0));
  return vec4<f32>(positions[index], 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
@fragment
fn main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.9, 0.3, 0.1, 1.0);
}`;

const COMPUTE_SHADER = `
@group(0) @binding(0) var<storage, read_write> counters: array<u32>;
@compute @workgroup_size(${COUNTERS})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  counters[id.x] = counters[id.x] * 2u + id.x;
}`;

function must<T>(result: { ok: true; value: T } | { ok: false; error: { hint: string } }): T {
  if (!result.ok) throw new Error(result.error.hint);
  return result.value;
}

async function recordFrame(): Promise<Tape> {
  const device = await requestRealGpuDevice();
  const recorder = instrumentGpuDevice(device);
  must(recorder.arm(1));

  const target = device.createTexture({
    size: { width: SIZE, height: SIZE, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: 0x11,
  });
  const view = target.createView({});
  const counters = device.createBuffer({ size: COUNTERS * 4, usage: 0x8c });
  const copy = device.createBuffer({ size: SIZE * SIZE * 4, usage: 0x0c });
  const vertex = device.createShaderModule({ code: VERTEX_SHADER });
  const fragment = device.createShaderModule({ code: FRAGMENT_SHADER });
  const compute = device.createShaderModule({ code: COMPUTE_SHADER });
  const emptyLayout = device.createBindGroupLayout({ entries: [] });
  const renderLayout = device.createPipelineLayout({ bindGroupLayouts: [emptyLayout] });
  const render = device.createRenderPipeline({
    layout: renderLayout,
    vertex: { module: vertex, entryPoint: 'main', buffers: [] },
    fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const storageLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: 0x4, buffer: { type: 'storage' } }],
  });
  const computeLayout = device.createPipelineLayout({ bindGroupLayouts: [storageLayout] });
  const pipeline = device.createComputePipeline({
    layout: computeLayout,
    compute: { module: compute, entryPoint: 'main' },
  });
  const bindGroup = device.createBindGroup({
    layout: storageLayout,
    entries: [{ binding: 0, resource: { buffer: counters } }],
  });

  const encoder = device.createCommandEncoder({});
  encoder.pushDebugGroup('frame');
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      { view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
    ],
  });
  pass.setPipeline(render);
  pass.draw(3, 1, 0, 0);
  pass.pushDebugGroup('middle');
  pass.draw(3, 1, 3, 0);
  pass.popDebugGroup();
  pass.draw(3, 1, 6, 0);
  pass.end();
  encoder.copyTextureToBuffer({ texture: target }, { buffer: copy, bytesPerRow: SIZE * 4 }, [
    SIZE,
    SIZE,
    1,
  ]);
  const computePass = encoder.beginComputePass();
  computePass.setPipeline(pipeline);
  computePass.setBindGroup(0, bindGroup);
  computePass.dispatchWorkgroups(1);
  computePass.dispatchWorkgroups(1);
  computePass.end();
  encoder.popDebugGroup();
  const command = encoder.finish();
  device.queue.writeBuffer(counters, 0, new Uint32Array(COUNTERS).fill(3));
  device.queue.submit([command]);
  await device.queue.onSubmittedWorkDone();
  recorder.onFrameEnd();
  const assembled = must(assembleTape(recorder));
  target.destroy();
  counters.destroy();
  copy.destroy();
  device.destroy();
  return must(decodeTape(assembled.bytes));
}

describe.skipIf(SKIP_DAWN)('ReplaySession.readAtWorks Dawn contract', () => {
  it('matches per-work readback across split render/compute passes, fallbacks and bootstrap reads', async () => {
    const tape = await recordFrame();
    const device = await requestRealGpuDevice();
    const replay = must(await openReplay(tape, device));
    const targetView = tape.events.find((event) => event.kind === 'beginRenderPass');
    if (targetView?.kind !== 'beginRenderPass') throw new Error('render pass missing');
    const viewId = targetView.colorAttachmentViewHandleIds[0] as string;
    const copyTo = tape.events.find((event) => event.kind === 'copyTextureToBuffer');
    if (copyTo?.kind !== 'copyTextureToBuffer') throw new Error('closure copy missing');
    const copyId = copyTo.destination.bufferHandleId;
    const counterId = tape.bootstrap.find(
      (resource) =>
        resource.kind === 'buffer' &&
        (resource.create as { desc?: { size?: number } }).desc?.size === COUNTERS * 4,
    )?.handleId;
    if (counterId === undefined) throw new Error('counter buffer missing');

    const submit = vi.spyOn(device.queue, 'submit');
    try {
      const duplicate = { resourceId: viewId, workIndex: 2 };
      const together = must(await replay.readAtWorks([duplicate, duplicate]));
      const togetherSubmissions = submit.mock.calls.length;
      submit.mockClear();
      const single = must(await replay.readAtWorks([duplicate]));
      expect(togetherSubmissions).toBe(submit.mock.calls.length);
      const [firstResult, secondResult] = together;
      const [referenceResult] = single;
      if (!firstResult || !secondResult || !referenceResult)
        throw new Error('Missing batched texture read');
      const first = must(firstResult);
      const second = must(secondResult);
      const reference = must(referenceResult);
      expect(Array.from(first.bytes)).toEqual(Array.from(reference.bytes));
      expect(Array.from(second.bytes)).toEqual(Array.from(reference.bytes));
      const original = second.bytes[0];
      first.bytes[0] = (first.bytes[0] ?? 0) ^ 255;
      expect(second.bytes[0]).toBe(original);
    } finally {
      submit.mockRestore();
    }

    const requests: BatchReadRequest[] = [
      { resourceId: viewId, workIndex: 2 },
      { resourceId: viewId, workIndex: 0 },
      { resourceId: viewId, workIndex: 1 },
      { resourceId: copyId, workIndex: 1 },
      { resourceId: counterId, workIndex: 3 },
      { resourceId: counterId, workIndex: 4, subresource: { offset: 16, size: 16 } },
      { resourceId: counterId },
      { resourceId: viewId, workIndex: 99 },
    ];
    const batch = must(await replay.readAtWorks(requests));
    expect(batch).toHaveLength(requests.length);
    for (const [slot, request] of requests.entries()) {
      const row = batch[slot];
      if (request.workIndex === 99) {
        expect(row?.ok).toBe(false);
        continue;
      }
      const expected =
        request.workIndex === undefined
          ? await replay.readResource(request.resourceId, request.subresource)
          : await replay.readResourceAtWork(
              request.resourceId,
              request.workIndex,
              request.subresource,
            );
      if (!expected.ok) {
        expect(row?.ok === false && row.error.code, `slot ${slot}`).toBe(expected.error.code);
        continue;
      }
      if (!row?.ok) throw new Error(`slot ${slot} failed: ${JSON.stringify(row)}`);
      expect(row.value.provenance.selectedWorkIndex, `slot ${slot}`).toBe(request.workIndex);
      expect(Array.from(row.value.bytes), `slot ${slot}`).toEqual(Array.from(expected.value.bytes));
    }
    const pixels = (slot: number) => {
      const row = batch[slot];
      if (!row?.ok) throw new Error(`slot ${slot} failed`);
      return row.value.bytes.filter((_, index) => index % 4 === 0 && _ > 128).length;
    };
    expect(pixels(1)).toBeGreaterThan(0);
    expect(pixels(2)).toBeGreaterThan(pixels(1));
    expect(pixels(0)).toBeGreaterThan(pixels(2));
    const words = (slot: number) => {
      const row = batch[slot];
      if (!row?.ok) throw new Error(`slot ${slot} failed`);
      return Array.from(new Uint32Array(row.value.bytes.slice().buffer));
    };
    expect(words(4).slice(0, 3)).toEqual([6, 7, 8]);
    expect(words(5)).toEqual([24, 27, 30, 33]);

    const works = buildFrameModel(tape).works;
    const bound = must(bindingReadRequest(works[4] as (typeof works)[number], 0, 0));
    expect(bound.resourceId).toBe(counterId);
    const [boundRead, target] = must(
      await replay.readAtWorks([bound, { resourceId: viewId, workIndex: 2 }]),
    );
    if (!boundRead?.ok || !target?.ok) throw new Error('binding batch failed');
    expect(Array.from(new Uint32Array(boundRead.value.bytes.slice().buffer))).toEqual(
      words(4).map((value, index) => value * 2 + index),
    );
    const counterImage = must(
      readbackImage(boundRead.value, { format: 'r32uint', width: 4, height: 4 }),
    );
    expect(imageStats(counterImage).max[0]).toBe((words(4)[15] as number) * 2 + 15);
    const targetImage = must(readbackImage(target.value));
    expect([targetImage.width, targetImage.height]).toEqual([SIZE, SIZE]);
    const stats = imageStats(targetImage);
    expect(stats.max[0]).toBeCloseTo(0.9, 2);
    expect(stats.min[0]).toBe(0);
    must(await replay.dispose());
    device.destroy();
  }, 120_000);

  it('times every pass with replay-owned timestamps and keeps the frame result', async () => {
    const tape = await recordFrame();
    const device = await requestRealGpuDevice({ requiredFeatures: ['timestamp-query'] });
    const replay = must(await openReplay(tape, device));
    const timing = must(await replay.timePasses());
    expect(timing.passes.map((pass) => [pass.kind, pass.workIndices])).toEqual([
      ['render', [0, 1, 2]],
      ['compute', [3, 4]],
    ]);
    for (const pass of timing.passes) expect(pass.gpuNanoseconds).toBeGreaterThan(0);
    expect(timing.totalGpuNanoseconds).toBeCloseTo(
      timing.passes.reduce((sum, pass) => sum + (pass.gpuNanoseconds ?? 0), 0),
    );
    const counters = tape.bootstrap.find(
      (resource) =>
        resource.kind === 'buffer' &&
        (resource.create as { desc?: { size?: number } }).desc?.size === COUNTERS * 4,
    )?.handleId as string;
    const read = must(await replay.readResourceAtWork(counters, 3, { offset: 0, size: 12 }));
    expect(Array.from(new Uint32Array(read.bytes.slice().buffer))).toEqual([6, 7, 8]);

    const plain = await (await requestRealGpuAdapter()).requestDevice();
    const untimed = must(await openReplay(tape, plain));
    expect(await untimed.timePasses()).toMatchObject({
      ok: false,
      error: { code: 'replay-capability-mismatch' },
    });
    must(await untimed.dispose());
    must(await replay.dispose());
    plain.destroy();
    device.destroy();
  }, 120_000);
});
