/// <reference types="@webgpu/types" />

import { attachGpuDeviceRecorder, decodeTape } from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import { createRhiCapture } from '../internal/rhi-capture';

const GPU_AVAILABLE = typeof navigator !== 'undefined' && navigator.gpu !== undefined;

function must<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
  label: string,
): T {
  if (result.ok) return result.value;
  const error = result.error as { readonly code?: unknown; readonly hint?: unknown };
  throw new Error(`${label}: ${String(error.code ?? 'unknown')} ${String(error.hint ?? '')}`);
}

describe.skipIf(!GPU_AVAILABLE)('App RHI capture capability in a real browser', () => {
  it('returns one digest-bearing artifact through the typed App capability', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter === null) throw new Error('requestAdapter returned null');
    const device = await adapter.requestDevice();
    const attached = must(await attachGpuDeviceRecorder(device), 'attachGpuDeviceRecorder');
    try {
      const buffer = device.createBuffer({ size: 16, usage: 0x2c });
      device.queue.writeBuffer(buffer, 0, new Uint8Array(16));
      const capture = createRhiCapture(attached);
      const pending = capture.captureFrame();
      must(await attached.frameBoundary(), 'capture snapshot boundary');
      const encoder = device.createCommandEncoder({});
      encoder.clearBuffer(buffer, 0, 16);
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      must(await attached.frameBoundary(), 'capture recording boundary');

      const result = await pending;
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.hint);
      expect(result.value.kind).toBe('rhi-tape');
      expect(result.value.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const decoded = decodeTape(result.value.bytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) throw new Error(decoded.error.hint);
      expect(decoded.value.header.formatVersion).toBe(7);
      expect(decoded.value.events.some((event) => event.kind === 'clearBuffer')).toBe(true);
    } finally {
      await attached.dispose();
      device.destroy();
    }
  }, 60_000);
});
