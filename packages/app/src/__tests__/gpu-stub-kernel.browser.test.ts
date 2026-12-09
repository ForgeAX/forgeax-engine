import { Camera, perspective } from '@forgeax/engine-render';
import { buildFrameModel, decodeTape } from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { createApp } from '../browser';
import { DEFAULT_WEBGPU_STUB_PROFILE, installedWebGpuStub } from '../execution/webgpu-stub';
import { attachBrowserGpuDeviceRecorder } from '../host-adapter';

// The stub replaces this realm's `navigator.gpu` for good, so this file holds only stub tests.
it('runs frames on the kernel-owned route over the no-op WebGPU stub', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.append(canvas);
  let frames = 0;
  let devices = 0;
  try {
    const created = await createApp(
      canvas,
      {
        gpuStub: DEFAULT_WEBGPU_STUB_PROFILE,
        gpuDeviceObserver: {
          deviceCreated() {
            devices += 1;
          },
          frameSubmitted() {
            frames += 1;
          },
        },
      },
      {
        shaderManifestUrl: '/shaders/manifest.json',
        attachGpuDeviceRecorder: attachBrowserGpuDeviceRecorder,
      },
    );
    expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
    if (!created.ok) return;
    try {
      expect(installedWebGpuStub()).toBe(DEFAULT_WEBGPU_STUB_PROFILE.name);
      expect(created.value.renderer.inspect().capabilities.backendKind).toBe('webgpu');
      // The kernel created its device on the stub; no RHI device was built for it.
      expect(devices).toBe(1);
      created.value.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
          },
        )
        .unwrap();
      const started = created.value.start();
      expect(started.ok, started.ok ? undefined : JSON.stringify(started.error)).toBe(true);
      await expect.poll(() => frames, { timeout: 30_000 }).toBeGreaterThanOrEqual(10);
      // The recorder attaches to the stub device as to any other; its tape has the frame's
      // commands and no pixel content.
      const captured = await created.value.rhiCapture?.captureFrame({ snapshotTimeoutMs: 10_000 });
      created.value.stop();
      expect(captured?.ok, captured?.ok ? undefined : JSON.stringify(captured?.error)).toBe(true);
      if (captured?.ok !== true) return;
      expect(
        buildFrameModel(decodeTape(captured.value.bytes).unwrap()).works.length,
      ).toBeGreaterThan(0);
    } finally {
      await created.value.dispose();
    }
  } finally {
    canvas.remove();
  }
});
