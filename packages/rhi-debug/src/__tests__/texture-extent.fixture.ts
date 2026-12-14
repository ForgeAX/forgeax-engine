import { expect } from 'vitest';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  requestReplayBackend,
} from '../index';
import { ambientGpu, requestRealGpuDevice } from './helpers/real-gpu-device';

/** Snapshot and readback must agree with the GPU's omitted-height default. */
export async function verifyTextureExtent(size: GPUExtent3D) {
  const device = await requestRealGpuDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const source = device.createTexture({
    label: 'extent-source',
    size,
    format: 'rgba8unorm',
    usage: 6,
  });
  const target = device.createTexture({ size: [4, 1], format: 'rgba8unorm', usage: 6 });
  const pixels = Uint8Array.from({ length: 16 }, (_, i) => i * 13);
  let freshBackend: Awaited<ReturnType<typeof requestReplayBackend>> | undefined;
  try {
    device.queue.writeTexture({ texture: source }, pixels, {}, [4]);
    await device.queue.onSubmittedWorkDone();
    const pending = recorder.captureFrame();
    const started = await recorder.frameBoundary();
    if (!started.ok) {
      await pending;
      throw started.error;
    }
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: source }, { texture: target }, [4]);
    device.queue.submit([encoder.finish()]);
    (await recorder.frameBoundary()).unwrap();
    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    const captured = tape.bootstrap.find((resource) => {
      const desc =
        'desc' in resource.create ? (resource.create.desc as { label?: string }) : undefined;
      return (
        resource.create.kind === 'createTexture' &&
        desc !== undefined &&
        desc.label === 'extent-source'
      );
    });
    if (!captured) throw new Error('source texture missing from bootstrap');
    expect(captured.initialData.reduce((sum, slice) => sum + slice.byteLength, 0)).toBe(16);
    const model = buildFrameModel(tape);
    expect(
      model.resourceLifecycle.resources.find((resource) => resource.handleId === captured.handleId)
        ?.byteEstimate,
    ).toMatchObject({ status: 'known', bytes: 16 });
    freshBackend = await requestReplayBackend(tape, ambientGpu());
    const replay = (await openReplay(tape, freshBackend.unwrap())).unwrap();
    try {
      const read = (await replay.readResource(captured.handleId)).unwrap();
      expect([...read.bytes]).toEqual([...pixels]);
      expect(read).toMatchObject({ width: 4, height: 1 });
    } finally {
      (await replay.dispose()).unwrap();
    }
  } finally {
    source.destroy();
    target.destroy();
    (await recorder.dispose()).unwrap();
    if (freshBackend?.ok) freshBackend.value.dispose();
    device.destroy();
  }
}
