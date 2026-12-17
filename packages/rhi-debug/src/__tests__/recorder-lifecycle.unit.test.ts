import { describe, expect, it } from 'vitest';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

describe('RecorderSession lifecycle', () => {
  it('turns device loss into a terminal failure and permits a fresh generation', async () => {
    const attached = await attachGpuDeviceRecorder(createStubGpuDevice());
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    const first = attached.value.captureFrame();
    attached.value.deviceLost();
    expect(await first).toMatchObject({ ok: false, error: { code: 'capture-unavailable' } });

    const second = attached.value.captureFrame();
    await attached.value.frameBoundary();
    await attached.value.frameBoundary();
    expect(await second).toMatchObject({ ok: true });
  });

  it('makes dispose idempotent and rejects later captures without throwing', async () => {
    const attached = await attachGpuDeviceRecorder(createStubGpuDevice());
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    expect((await attached.value.dispose()).ok).toBe(true);
    expect((await attached.value.dispose()).ok).toBe(true);
    expect(await attached.value.captureFrame()).toMatchObject({
      ok: false,
      error: { code: 'capture-unavailable' },
    });
  });
});
