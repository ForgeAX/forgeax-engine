// @forgeax/engine-rhi-debug/src/replay/gpu -- replay a tape on a device this package creates.

/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import type { Tape } from '../protocol/types';
import {
  createShaderModule,
  disposeDevice,
  type GpuLike,
  requestAdapterFrom,
} from '../webgpu-adapter/index';
import { replayDeviceRequest } from './device-request';
import { openReplay, type ReplayBackend, type ReplaySession } from './session';

/**
 * A fresh WebGPU device for replay. Pass it to `openReplay` as its backend; several sessions
 * may share it. The caller names no RHI package: the adapter replay drives the device
 * through is private to this package.
 */
export interface GpuReplayBackend extends ReplayBackend {
  /** The device itself, for readback or error scopes around replayed work. */
  readonly gpuDevice: GPUDevice;
  /** Destroys the device. Dispose the sessions opened on it first. */
  dispose(): void;
}

/** Requests a device from `gpu` with the features and limits `tape` recorded. */
export async function requestReplayBackend(
  tape: Tape,
  gpu: GpuLike,
  options: { readonly powerPreference?: GPUPowerPreference } = {},
): Promise<Result<GpuReplayBackend, RhiDebugError>> {
  const adapter = await requestAdapterFrom(gpu, {
    powerPreference: options.powerPreference ?? 'high-performance',
  });
  if (!adapter.ok) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `no WebGPU adapter: ${adapter.error.code}`,
    });
  }
  const device = await adapter.value.requestDevice(
    replayDeviceRequest(tape, adapter.value.features, adapter.value.limits),
  );
  if (!device.ok) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `the adapter refused the recorded device request: ${device.error.code}`,
    });
  }
  const native = device.value.nativeDevice();
  if (!native.ok) {
    disposeDevice(device.value);
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `the device exposes no GPUDevice: ${native.error.code}`,
    });
  }
  return ok({
    device: device.value,
    createShaderModule,
    gpuDevice: native.value,
    dispose: () => disposeDevice(device.value),
  });
}

/** One replay session together with the fresh device it runs on. */
export interface GpuReplay {
  readonly replay: ReplaySession;
  readonly device: GPUDevice;
  /** Disposes the session, then destroys the device. */
  dispose(): Promise<Result<void, RhiDebugError>>;
}

/** `requestReplayBackend` followed by `openReplay`, for a caller that opens one session. */
export async function openReplayOnGpu(
  tape: Tape,
  gpu: GpuLike,
  options: {
    readonly powerPreference?: GPUPowerPreference;
    /** Runs on the new device before any taped call, e.g. to push an error scope. */
    readonly beforeReplay?: (device: GPUDevice) => void;
  } = {},
): Promise<Result<GpuReplay, RhiDebugError>> {
  const backend = await requestReplayBackend(tape, gpu, options);
  if (!backend.ok) return backend;
  options.beforeReplay?.(backend.value.gpuDevice);
  const replay = await openReplay(tape, backend.value);
  if (!replay.ok) {
    backend.value.dispose();
    return replay;
  }
  return ok({
    replay: replay.value,
    device: backend.value.gpuDevice,
    async dispose() {
      const disposed = await replay.value.dispose();
      backend.value.dispose();
      return disposed;
    },
  });
}
