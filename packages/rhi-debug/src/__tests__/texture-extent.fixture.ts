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

/** A later frame samples a resident volume, so all mip depths must survive the snapshot. */
export async function verifyVolumeSnapshot() {
  const device = await requestRealGpuDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const desc = {
    dimension: '3d',
    size: { width: 8, height: 4, depthOrArrayLayers: 5 },
    format: 'r8unorm',
    mipLevelCount: 4,
    usage: 7,
  } as const;
  const source = device.createTexture({ ...desc, label: 'volume-source' });
  const target = device.createTexture(desc);
  let backend: Awaited<ReturnType<typeof requestReplayBackend>> | undefined;
  try {
    const slices = [];
    for (let mipLevel = 0; mipLevel < 4; mipLevel++) {
      const width = Math.max(1, 8 >> mipLevel);
      const height = Math.max(1, 4 >> mipLevel);
      for (let z = 0; z < Math.max(1, 5 >> mipLevel); z++) {
        const bytes = Uint8Array.from(
          { length: width * height },
          (_, i) => i + 32 * z + 7 * mipLevel,
        );
        device.queue.writeTexture(
          { texture: source, mipLevel, origin: [0, 0, z] },
          bytes,
          { bytesPerRow: width },
          [width, height, 1],
        );
        slices.push({ mipLevel, z, bytes });
      }
    }
    await device.queue.onSubmittedWorkDone();
    const pending = recorder.captureFrame();
    const started = await recorder.frameBoundary();
    if (!started.ok) {
      await pending;
      throw started.error;
    }
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: source }, { texture: target }, [8, 4, 5]);
    device.queue.submit([encoder.finish()]);
    (await recorder.frameBoundary()).unwrap();
    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    const resource = tape.bootstrap.find(
      (row) =>
        row.create.kind === 'createTexture' &&
        (row.create.desc as GPUTextureDescriptor).label === 'volume-source',
    );
    if (!resource) throw Error('Missing 3D texture');
    expect(resource.initialData.reduce((sum, item) => sum + item.byteLength, 0)).toBe(179);
    backend = await requestReplayBackend(tape, ambientGpu());
    const replay = (await openReplay(tape, backend.unwrap())).unwrap();
    try {
      for (const { mipLevel, z, bytes } of slices) {
        const result = (
          await replay.readResource(resource.handleId, { mipLevel, arrayLayer: z })
        ).unwrap();
        expect([...result.bytes]).toEqual([...bytes]);
      }
      expect(
        (await replay.readResource(resource.handleId, { mipLevel: 1, arrayLayer: 2 })).ok,
      ).toBe(false);
    } finally {
      (await replay.dispose()).unwrap();
    }
  } finally {
    source.destroy();
    target.destroy();
    (await recorder.dispose()).unwrap();
    if (backend?.ok) backend.value.dispose();
    device.destroy();
  }
}
