import { Camera, perspective } from '@forgeax/engine-render';
import { buildFrameModel, decodeTape, installRhiDebugHostHooks } from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { decodeKernelJournal, isKernelJournal } from '../../../render-kernel/src/wasm-wgpu-journal';
import { createApp } from '../browser';
import { attachBrowserGpuDeviceRecorder } from '../host-adapter';

it('captures an App frame from the WebGPU device its kernel owns', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.append(canvas);
  let recordedDevices = 0;
  try {
    installRhiDebugHostHooks();
    const created = await createApp(canvas, undefined, {
      shaderManifestUrl: '/shaders/manifest.json',
      attachGpuDeviceRecorder: (device, surface) => {
        recordedDevices += 1;
        return attachBrowserGpuDeviceRecorder(device, surface);
      },
    });
    expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
    if (!created.ok) return;
    try {
      expect(recordedDevices).toBe(1);
      expect(created.value.rhiCapture).toBeDefined();
      created.value.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.25, 0.5, 0.75, 1],
            },
          },
        )
        .unwrap();
      const started = created.value.start();
      expect(started.ok, started.ok ? undefined : JSON.stringify(started.error)).toBe(true);
      if (!started.ok) return;
      const captured = await created.value.rhiCapture?.captureFrame({ snapshotTimeoutMs: 10_000 });
      created.value.stop();
      expect(captured?.ok, captured?.ok ? undefined : JSON.stringify(captured?.error)).toBe(true);
      if (captured?.ok !== true) return;
      const works = buildFrameModel(decodeTape(captured.value.bytes).unwrap()).works;
      // The frame clears and presents, so the tape holds at least one pass with an attachment.
      expect(works.some((work) => work.attachments !== null)).toBe(true);
    } finally {
      await created.value.dispose();
    }
  } finally {
    canvas.remove();
  }
});

it('reports the kernel-owned device and each submitted frame to a host observer', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.append(canvas);
  const devices: GPUDevice[] = [];
  let frames = 0;
  try {
    const created = await createApp(
      canvas,
      {
        gpuDeviceObserver: {
          deviceCreated(device) {
            devices.push(device);
          },
          frameSubmitted() {
            frames += 1;
          },
        },
      },
      { shaderManifestUrl: '/shaders/manifest.json' },
    );
    expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
    if (!created.ok) return;
    try {
      expect(devices).toHaveLength(1);
      expect(typeof devices[0]?.createBuffer).toBe('function');
      created.value.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
          },
        )
        .unwrap();
      expect(created.value.start().ok).toBe(true);
      await expect.poll(() => frames, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
      created.value.stop();
    } finally {
      await created.value.dispose();
    }
  } finally {
    canvas.remove();
  }
});

it('captures an App frame on WebGL2 from the WebGPU twin of its kernel', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.append(canvas);
  try {
    const created = await createApp(
      canvas,
      { renderBackend: 'webgl2' },
      {
        shaderManifestUrl: '/shaders/manifest.json',
        attachGpuDeviceRecorder: attachBrowserGpuDeviceRecorder,
      },
    );
    expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
    if (!created.ok) return;
    try {
      expect(created.value.renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
      created.value.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.25, 0.5, 0.75, 1],
            },
          },
        )
        .unwrap();
      expect(created.value.start().ok).toBe(true);
      const captured = await created.value.rhiCapture?.captureFrame({ snapshotTimeoutMs: 10_000 });
      created.value.stop();
      expect(captured?.ok, captured?.ok ? undefined : JSON.stringify(captured?.error)).toBe(true);
      if (captured?.ok !== true) return;
      const works = buildFrameModel(decodeTape(captured.value.bytes).unwrap()).works;
      expect(works.some((work) => work.attachments !== null)).toBe(true);
    } finally {
      await created.value.dispose();
    }
  } finally {
    canvas.remove();
  }
});

it('captures a kernel journal on WebGL2 when the host grants no WebGPU adapter', {
  timeout: 120_000,
}, async () => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.append(canvas);
  Object.defineProperty(navigator, 'gpu', {
    configurable: true,
    value: { requestAdapter: async () => null },
  });
  let recordedDevices = 0;
  try {
    installRhiDebugHostHooks();
    const created = await createApp(canvas, undefined, {
      shaderManifestUrl: '/shaders/manifest.json',
      attachGpuDeviceRecorder: (device, surface) => {
        recordedDevices += 1;
        return attachBrowserGpuDeviceRecorder(device, surface);
      },
    });
    expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
    if (!created.ok) return;
    try {
      expect(created.value.renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
      expect(recordedDevices).toBe(0);
      created.value.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.25, 0.5, 0.75, 1],
            },
          },
        )
        .unwrap();
      expect(created.value.start().ok).toBe(true);
      const captured = await created.value.rhiCapture?.captureFrame({ snapshotTimeoutMs: 10_000 });
      created.value.stop();
      expect(captured?.ok, captured?.ok ? undefined : JSON.stringify(captured?.error)).toBe(true);
      if (captured?.ok !== true) return;
      expect(isKernelJournal(captured.value.bytes)).toBe(true);
      const journal = decodeKernelJournal(captured.value.bytes);
      if (!journal.ok) throw new Error(journal.reason);
      expect(journal.journal.surface).toMatchObject({ width: 64, height: 64 });
      expect(
        journal.journal.calls.filter((call) => call.name === 'submit_frame_words').length,
      ).toBeGreaterThan(0);
    } finally {
      await created.value.dispose();
    }
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(navigator, 'gpu');
    else Object.defineProperty(navigator, 'gpu', descriptor);
    canvas.remove();
  }
});
