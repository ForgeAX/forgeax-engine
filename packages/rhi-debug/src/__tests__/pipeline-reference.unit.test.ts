import { describe, expect, it } from 'vitest';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

describe('capture-owned pipeline reference', () => {
  it('links two same-source pipelines to their actual encoded handles without query events', async () => {
    const device = createStubGpuDevice();
    const a = (await attachGpuDeviceRecorder(device)).unwrap();
    try {
      const shader = device.createShaderModule({
        code: '@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0); }',
      });
      const createPipeline = () =>
        device.createRenderPipeline({
          label: 'same-label',
          layout: 'auto',
          vertex: { module: shader, entryPoint: 'vs', buffers: [] },
          primitive: { topology: 'triangle-list' },
        });
      const pipelines = [createPipeline(), createPipeline()] as const;
      const capture = a.captureFrame();
      const generation = a.captureGeneration;
      expect(a.readPipelineReference(device, pipelines[0], generation)).toBeUndefined();
      (await a.frameBoundary()).unwrap();
      const references = pipelines.map((pipeline) => {
        const reference = a.readPipelineReference(device, pipeline, generation);
        if (reference === undefined) throw new Error('actual pipeline reference unavailable');
        expect(Object.isFrozen(reference)).toBe(true);
        for (let i = 0; i < 8; i += 1)
          expect(a.readPipelineReference(device, pipeline, generation)).toEqual(reference);
        return reference;
      });
      expect(references[0]?.handleId).not.toBe(references[1]?.handleId);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [] });
      for (const pipeline of pipelines) {
        pass.setPipeline(pipeline);
        pass.draw(3);
      }
      pass.end();
      device.queue.submit([encoder.finish()]);
      (await a.frameBoundary()).unwrap();
      const tape = (await capture).unwrap().tape;
      expect(
        tape.events
          .filter((event) => event.kind === 'setPipeline')
          .map((event) => event.pipelineHandleId),
      ).toEqual(references.map((reference) => reference.handleId));
      expect(tape.events.filter((event) => event.kind === 'draw')).toHaveLength(2);
      const creates = tape.bootstrap.filter(
        (resource) => resource.create.kind === 'createRenderPipeline',
      );
      expect(creates.map((resource) => resource.handleId).sort()).toEqual(
        references.map((reference) => reference.handleId).sort(),
      );
      expect(creates).toHaveLength(2);
      expect(a.readPipelineReference(device, pipelines[0], generation)).toBeUndefined();

      const nextCapture = a.captureFrame();
      const nextGeneration = a.captureGeneration;
      (await a.frameBoundary()).unwrap();
      expect(nextGeneration).toBeGreaterThan(generation);
      expect(a.readPipelineReference(device, pipelines[0], generation)).toBeUndefined();
      expect(a.readPipelineReference(device, pipelines[0], nextGeneration)).toEqual({
        captureGeneration: nextGeneration,
        handleId: references[0]?.handleId,
      });
      expect(references[0]?.captureGeneration).toBe(generation);
      (await a.frameBoundary()).unwrap();
      expect((await nextCapture).ok).toBe(true);
    } finally {
      (await a.dispose()).unwrap();
    }
  });

  it('queries the real handle without registering unknown or foreign handles', async () => {
    const device = createStubGpuDevice();
    const attached = await attachGpuDeviceRecorder(device);
    if (!attached.ok) throw attached.error;
    const a = attached.value;
    const shader = device.createShaderModule({
      code: '@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0); }',
    });
    const p = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'vs', buffers: [] },
      primitive: { topology: 'triangle-list' },
    });
    const pending = a.captureFrame();
    const generation = a.captureGeneration;
    await a.frameBoundary();
    const ref = a.readPipelineReference(device, p, generation);
    expect(ref).toEqual({
      captureGeneration: generation,
      handleId: expect.stringMatching(/^renderPipeline:/),
    });
    const second = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'vs', buffers: [] },
      primitive: { topology: 'triangle-list' },
    });
    const before = a.readPipelineReference(device, second, generation);
    expect(a.readPipelineReference(device, {} as GPURenderPipeline, generation)).toBeUndefined();
    const third = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'vs', buffers: [] },
      primitive: { topology: 'triangle-list' },
    });
    const after = a.readPipelineReference(device, third, generation);
    expect(Number(after?.handleId.split(':')[1]) - Number(before?.handleId.split(':')[1])).toBe(1);
    expect(a.readPipelineReference(device, p, generation - 1)).toBeUndefined();
    const foreign = createStubGpuDevice();
    expect(a.readPipelineReference(foreign, p, generation)).toBeUndefined();
    await a.frameBoundary();
    expect((await pending).ok).toBe(true);
    expect(a.readPipelineReference(device, p, generation)).toBeUndefined();
    a.deviceLost();
    const next = a.captureFrame();
    await a.frameBoundary();
    expect(a.readPipelineReference(device, p, a.captureGeneration)).toBeUndefined();
    await a.frameBoundary();
    await next;
    const cancelled = new AbortController();
    const pendingCancellation = a.captureFrame({ signal: cancelled.signal });
    const cancelGeneration = a.captureGeneration;
    await a.frameBoundary();
    cancelled.abort();
    expect((await pendingCancellation).ok).toBe(false);
    expect(a.captureGeneration).toBeGreaterThan(cancelGeneration);
    expect(a.readPipelineReference(device, third, cancelGeneration)).toBeUndefined();
    const disposeGeneration = a.captureGeneration;
    await a.dispose();
    expect(a.captureGeneration).toBeGreaterThan(disposeGeneration);
    expect(a.readPipelineReference(device, third, a.captureGeneration)).toBeUndefined();
  });
});
