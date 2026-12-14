import { describe, expect, it } from 'vitest';
import { decodeTape } from '../protocol/codec';
import { instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { createStubGpuCanvasContext, createStubGpuDevice } from './helpers/stub-gpu-device';

describe('recorder GPUCanvasContext surface instrumentation', () => {
  it('captures swapchain configuration, synthetic swapchain texture + view, and render pass presentation', () => {
    const device = createStubGpuDevice();
    const surface = createStubGpuCanvasContext(64, 64);
    const recorder = instrumentGpuDevice(device, { surface });

    recorder.arm(1).unwrap();
    surface.configure({
      device,
      format: 'bgra8unorm',
      colorSpace: 'display-p3',
      alphaMode: 'premultiplied',
    });

    const texture = surface.getCurrentTexture();
    const repeated = surface.getCurrentTexture();
    expect(repeated).toBe(texture);

    const view = texture.createView({ format: 'bgra8unorm' });
    const encoder = device.createCommandEncoder({});
    encoder
      .beginRenderPass({
        colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
      })
      .end();
    device.queue.submit([encoder.finish()]);
    recorder.onFrameEnd();

    const assembled = assembleTape(recorder).unwrap();
    const tape = decodeTape(assembled.bytes).unwrap();
    const capturedView = tape.bootstrap.find((resource) => resource.kind === 'texture-view');
    expect(capturedView).toBeDefined();
    if (!capturedView) return;
    expect(capturedView.create).toMatchObject({
      kind: 'createTextureView',
      desc: { format: 'bgra8unorm' },
    });
    const sourceHandleId =
      capturedView.create.kind === 'createTextureView'
        ? capturedView.create.sourceHandleId
        : undefined;
    expect(typeof sourceHandleId).toBe('string');
    const capturedTexture = tape.bootstrap.find(
      (resource) => resource.kind === 'texture' && resource.handleId === sourceHandleId,
    );
    expect(tape.header.rhiCaps).toMatchObject({
      canvasFormat: 'bgra8unorm',
      canvasColorSpace: 'display-p3',
    });
    expect(capturedTexture?.create).toMatchObject({
      kind: 'createTexture',
      origin: 'swapchain',
      desc: {
        format: 'bgra8unorm',
        size: expect.objectContaining({ width: 64, height: 64 }),
      },
    });
    expect(tape.events).toContainEqual(
      expect.objectContaining({
        kind: 'beginRenderPass',
        colorAttachmentViewHandleIds: expect.arrayContaining([capturedView.handleId]),
      }),
    );
    expect(tape.events).toContainEqual(expect.objectContaining({ kind: 'submit' }));
  });

  it('restores unpatched surface methods when attachGpuDeviceRecorder disposes', async () => {
    const device = createStubGpuDevice();
    const surface = createStubGpuCanvasContext(32, 32);
    const originalConfigure = surface.configure;
    const originalGetCurrentTexture = surface.getCurrentTexture;

    const attachment = (await attachGpuDeviceRecorder(device, { surface })).unwrap();
    expect(surface.configure).not.toBe(originalConfigure);
    expect(surface.getCurrentTexture).not.toBe(originalGetCurrentTexture);

    (await attachment.dispose()).unwrap();
    expect(surface.configure).toBe(originalConfigure);
    expect(surface.getCurrentTexture).toBe(originalGetCurrentTexture);
  });
});
