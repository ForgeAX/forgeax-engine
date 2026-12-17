import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { attachGpuDeviceRecorder, openReplay } from '../index';
import { decodeTape } from '../protocol/codec';
import * as readback from '../readback';
import { instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

describe('RecorderSession direct GPUDevice consumer', () => {
  it('identifies a pending resource hash after GPU mapping completes instead of reporting an empty readback', async () => {
    vi.useFakeTimers();
    let finishHash: ((bytes: ArrayBuffer) => void) | undefined;
    const digest = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishHash = resolve;
        }),
    );
    vi.stubGlobal('crypto', { subtle: { digest } });
    const mappedBatch = vi
      .spyOn(readback, 'readbackBufferBytesBatch')
      .mockImplementation(async (_device, requests, callbacks) => {
        for (const request of requests) {
          callbacks?.onResourceStart?.(request.handleId);
          callbacks?.onResourceComplete?.(request.handleId);
        }
        return ok(
          new Map(requests.map((request) => [request.handleId, new ArrayBuffer(request.size)])),
        );
      });
    const device = createStubGpuDevice();
    const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
    try {
      device.createBuffer({ label: 'hash-owner', size: 16, usage: 0x0c });
      device.createBuffer({ label: 'next-hash', size: 32, usage: 0x0c });
      const capture = attachment.captureFrame({ snapshotTimeoutMs: 20 });
      const boundary = attachment.frameBoundary();
      await vi.advanceTimersByTimeAsync(20);
      expect(digest).toHaveBeenCalledTimes(1);
      expect(await capture).toMatchObject({
        ok: false,
        error: {
          code: 'capture-timeout',
          detail: {
            cause: 'resource SHA-256 did not complete before the bounded snapshot timeout',
            progress: {
              snapshotStage: 'resource-hash',
              completedResources: 0,
              currentHandleId: expect.stringMatching(/^buffer:/),
              currentKind: 'buffer',
              currentSizeBytes: 16,
            },
          },
        },
      });
      await boundary;
    } finally {
      await attachment.dispose();
      finishHash?.(new ArrayBuffer(32));
      mappedBatch.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('preserves snapshot progress when the device queue rejects before resource readback', async () => {
    const device = createStubGpuDevice();
    device.queue.onSubmittedWorkDone = async () => {
      throw new Error('controlled queue completion failure');
    };
    const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
    try {
      device.createBuffer({ size: 16, usage: 0x80 | 0x0c });
      const capture = attachment.captureFrame();
      await attachment.frameBoundary();
      expect(await capture).toMatchObject({
        ok: false,
        error: {
          code: 'capture-snapshot-failed',
          detail: {
            cause: 'Error: controlled queue completion failure',
            progress: {
              snapshotStage: 'queue-drain',
              totalResources: 1,
              completedResources: 0,
              currentHandleId: null,
              elapsedMs: expect.any(Number),
            },
          },
        },
      });
    } finally {
      await attachment.dispose();
    }
  });

  it('captures pre-frame views used only as MSAA resolve targets', async () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);
    const createView = (label: string, sampleCount: number) => {
      const texture = device.createTexture({
        label,
        size: { width: 4, height: 4, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        sampleCount,
        usage: 0x10,
      });
      return texture.createView({});
    };
    const multisampleView = createView('multisample-color', 4);
    const resolveView = createView('resolve-only', 1);
    createView('unused-color', 1);

    recorder.arm(1).unwrap();
    const encoder = device.createCommandEncoder({});
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        null,
        {
          view: multisampleView,
          resolveTarget: resolveView,
          loadOp: 'clear',
          storeOp: 'discard',
          clearValue: { r: 1, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    recorder.onFrameEnd();
    const tape = decodeTape(assembleTape(recorder).unwrap().bytes).unwrap();
    const views = tape.bootstrap.filter((resource) => resource.kind === 'texture-view');
    expect(views).toHaveLength(2);
    const begin = tape.events.find((event) => event.kind === 'beginRenderPass');
    expect(begin?.kind).toBe('beginRenderPass');
    if (begin?.kind !== 'beginRenderPass') throw new Error('render pass was not captured');
    const resolveId = begin.colorAttachmentResolveTargetHandleIds?.[1];
    expect(resolveId).toBeDefined();
    expect(views.some((resource) => resource.handleId === resolveId)).toBe(true);
    const replay = (await openReplay(tape, createStubGpuDevice())).unwrap();
    (await replay.dispose()).unwrap();
  });

  it.each([
    false,
    true,
  ])('replays labelled pipeline-derived layouts created during recording=%s', async (duringCapture) => {
    const source = '@compute @workgroup_size(1) fn main() {}';
    const device = createStubGpuDevice();
    const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
    const shader = device.createShaderModule({ code: source });
    let capture: ReturnType<typeof attachment.captureFrame> | undefined;
    if (duringCapture) {
      capture = attachment.captureFrame();
      (await attachment.frameBoundary()).unwrap();
    }
    const pipeline = device.createComputePipeline({
      label: 'irradiance-field.traceProbes',
      layout: 'auto',
      compute: { module: shader, entryPoint: 'main' },
    });
    const layout = pipeline.getBindGroupLayout(0);
    const bindings = device.createBindGroup({ layout, entries: [] });
    if (capture === undefined) {
      capture = attachment.captureFrame();
      (await attachment.frameBoundary()).unwrap();
    }
    const encoder = device.createCommandEncoder({});
    const pass = encoder.beginComputePass({});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([encoder.finish()]);
    (await attachment.frameBoundary()).unwrap();
    const tape = decodeTape((await capture).unwrap().bytes).unwrap();
    const layoutIndex = tape.bootstrap.findIndex(
      (item) => item.create.kind === 'getBindGroupLayout',
    );
    expect(layoutIndex).toBeGreaterThanOrEqual(0);
    const pipelineIndex = tape.bootstrap.findIndex(
      (item) => item.create.kind === 'createComputePipeline',
    );
    expect(pipelineIndex).toBeLessThan(layoutIndex);
    expect(tape.bootstrap[pipelineIndex]?.create).toMatchObject({
      desc: { label: 'irradiance-field.traceProbes' },
    });
    const replay = await openReplay(tape, createStubGpuDevice());
    expect(replay.ok).toBe(true);
    await attachment.dispose();
  });

  it('captures one steady frame into a strict v7 artifact', async () => {
    const attached = await attachGpuDeviceRecorder(createStubGpuDevice());
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    const capture = attached.value.captureFrame();
    expect((await attached.value.frameBoundary()).ok).toBe(true);
    expect((await attached.value.frameBoundary()).ok).toBe(true);
    const result = await capture;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const decoded = decodeTape(result.value.bytes);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value.header.formatVersion).toBe(7);
    expect(decoded.value.header.eventCount).toBe(1);
    expect(decoded.value.events[0]?.kind).toBe('frameMark');
  });

  it('records an empty compute pass as exactly one beginComputePass/endComputePass pair', async () => {
    const device = createStubGpuDevice();
    const attached = await attachGpuDeviceRecorder(device);
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    const capture = attached.value.captureFrame();
    expect((await attached.value.frameBoundary()).ok).toBe(true);
    const encoder = device.createCommandEncoder({});
    encoder.beginComputePass({ label: 'timing-marker' }).end();
    device.queue.submit([encoder.finish()]);
    expect((await attached.value.frameBoundary()).ok).toBe(true);

    const result = await capture;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const decoded = decodeTape(result.value.bytes);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const passEvents = decoded.value.events.filter(
      (event) => event.kind === 'beginComputePass' || event.kind === 'endComputePass',
    );
    expect(passEvents).toHaveLength(2);
    expect(passEvents.map((event) => event.kind)).toEqual(['beginComputePass', 'endComputePass']);
    expect(passEvents[0]).toMatchObject({
      kind: 'beginComputePass',
      desc: { label: 'timing-marker' },
    });

    const replayed = await openReplay(decoded.value, createStubGpuDevice());
    expect(replayed.ok).toBe(true);
  });
});

it('captures only the complete frame after the snapshot boundary', async () => {
  const device = createStubGpuDevice();
  const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
  const submit = (label: string) => {
    const encoder = device.createCommandEncoder({ label });
    device.queue.submit([encoder.finish()]);
  };
  const capture = attachment.captureFrame();
  submit('preceding-frame');
  (await attachment.frameBoundary()).unwrap();
  submit('captured-frame');
  (await attachment.frameBoundary()).unwrap();
  const result = (await capture).unwrap();
  expect(result.tape.events.filter((event) => event.kind === 'submit')).toHaveLength(1);
  (await attachment.dispose()).unwrap();
});

it('captures independent render pass and bundle addresses when view and material share a scratch window', async () => {
  const device = createStubGpuDevice();
  const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
  try {
    const capture = attachment.captureFrame();
    (await attachment.frameBoundary()).unwrap();
    const uniform = device.createBuffer({ size: 1024, usage: 64 | 8 });
    const group = (count: number) => {
      const layout = device.createBindGroupLayout({
        entries: Array.from({ length: count }, (_, binding) => ({
          binding,
          visibility: 3,
          buffer: { type: 'uniform' as const, hasDynamicOffset: true },
        })),
      });
      return device.createBindGroup({
        layout,
        entries: Array.from({ length: count }, (_, binding) => ({
          binding,
          resource: { buffer: uniform, size: 16 },
        })),
      });
    };
    const view = group(2);
    const material = group(1);
    const plain = group(0);
    const words = new Uint32Array(2);
    const write = (
      commands: GPURenderPassEncoder | GPURenderBundleEncoder,
      first: number,
      next: number,
    ) => {
      words.set([first, 0]);
      commands.setBindGroup(0, view, words, 0, 2);
      words[0] = next;
      commands.setBindGroup(1, material, words, 0, 1);
      commands.setBindGroup(1, material, [0]);
      commands.setBindGroup(1, plain);
      words.fill(768);
    };
    const bundle = device.createRenderBundleEncoder({ colorFormats: ['rgba8unorm'] });
    write(bundle, 512, 256);
    const saved = bundle.finish();
    const encoder = device.createCommandEncoder();
    const target = device.createTexture({
      size: { width: 1, height: 1 },
      format: 'rgba8unorm',
      usage: 16,
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView({}),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    write(pass, 256, 512);
    pass.executeBundles([saved]);
    pass.end();
    device.queue.submit([encoder.finish()]);
    (await attachment.frameBoundary()).unwrap();
    const tape = decodeTape((await capture).unwrap().bytes).unwrap();
    expect(
      tape.events
        .filter((event) => event.kind === 'setBindGroup')
        .map((event) => [event.index, event.dynamicOffsets]),
    ).toEqual([
      [0, [256, 0]],
      [1, [512]],
      [1, [0]],
      [1, undefined],
      [0, [512, 0]],
      [1, [256]],
      [1, [0]],
      [1, undefined],
    ]);
  } finally {
    await attachment.dispose();
  }
});
