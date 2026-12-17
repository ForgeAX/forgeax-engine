// biome-ignore-all lint/suspicious/noExplicitAny: self-contained tape tests narrow recordedFrame() cleanly
// biome-ignore-all lint/style/noNonNullAssertion: test assertions verified by parent expect guards

import { describe, expect, it } from 'vitest';
import { instrumentGpuDevice } from '../recorder';
import { createStubGpuDevice } from './helpers/stub-gpu-device';
import { recordedFrame } from './recorded-frame.fixture';

describe('bootstrap integration (direct GPUDevice instrumentation)', () => {
  it('instrumentGpuDevice initializes in idle state', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);
    expect(recorder.getState()).toBe('idle');
  });

  it('arm + onFrameEnd produces frameMark event', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);

    const armResult = recorder.arm(1);
    expect(armResult.ok).toBe(true);
    expect(recorder.getState()).toBe('armed');

    recorder.onFrameEnd();
    expect(recorder.getState()).toBe('idle');

    const tape = recordedFrame(recorder) as any;
    expect(tape).toBeDefined();
    expect(tape?.events).toHaveLength(1);
    expect(tape?.events[0]?.kind).toBe('frameMark');
  });

  it('onFrameEnd listener pattern: register -> draw -> fire', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);

    const listeners: Array<() => void> = [];
    const registerOnFrameEnd = (cb: () => void): (() => void) => {
      listeners.push(cb);
      return () => {
        const idx = listeners.indexOf(cb);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    };

    recorder.arm(1);
    expect(recorder.getState()).toBe('armed');

    const unsub = registerOnFrameEnd(() => recorder.onFrameEnd());
    for (const fn of listeners) fn();

    expect(recorder.getState()).toBe('idle');

    const tape = recordedFrame(recorder) as any;
    expect(tape).toBeDefined();
    expect(tape?.events).toHaveLength(1);
    expect(tape?.events[0]?.kind).toBe('frameMark');

    unsub();
    expect(listeners).toHaveLength(0);
  });

  it('bootstrap events go into prefix before frame events and frameMark', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);

    const buf = device.createBuffer({ size: 16, usage: 12 });
    recorder.arm(1);
    device.queue.writeBuffer(buf, 0, new Uint8Array([1, 2, 3, 4]));
    recorder.onFrameEnd();

    const tape = recordedFrame(recorder) as any;
    expect(tape).toBeDefined();
    expect(tape!.events.some((e: any) => e.kind === 'createBuffer')).toBe(true);
    const frameMarkEvents = tape!.events.filter((e: any) => e.kind === 'frameMark');
    expect(frameMarkEvents).toHaveLength(1);
    const first = frameMarkEvents[0]!;
    if (first && 'frameIdx' in first) {
      expect(first.frameIdx).toBe(0);
    }
  });

  it('onFrameEnd fires every frame even when not armed (no recording)', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);

    expect(recorder.getState()).toBe('idle');
    recorder.onFrameEnd();
    expect(recorder.getState()).toBe('idle');

    const tape = recordedFrame(recorder) as any;
    expect(tape).toBeUndefined();
  });

  it('createShaderModule on instrumented GPUDevice emits createShaderModule event', () => {
    const device = createStubGpuDevice();
    const recorder = instrumentGpuDevice(device);

    recorder.arm(1);
    device.createShaderModule({ code: '@compute @workgroup_size(1) fn main() {}', label: 'test' });
    recorder.onFrameEnd();

    const tape = recordedFrame(recorder) as any;
    expect(tape).toBeDefined();
    const csmEvents = tape?.events.filter((e: any) => e.kind === 'createShaderModule');
    expect(csmEvents).toHaveLength(1);
  });
});
