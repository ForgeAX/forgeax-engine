// @forgeax/engine-rhi-debug/src/replay/gpu -- replay a tape on a fresh GPUDevice from a GPU provider.

/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import {
  type GpuAdapterLike,
  type GpuLike,
  normalizeDeviceDescriptor,
  projectAdapterCapabilities,
} from '../internal/webgpu-dictionaries';
import type { Tape } from '../protocol/types';
import { replayDeviceRequest } from './device-request';
import { compileReplayShaderModule } from './execute-support';
import { openReplay, type ReplayBackend, type ReplaySession } from './session';

export type { GpuAdapterLike, GpuLike } from '../internal/webgpu-dictionaries';

/**
 * A fresh WebGPU device for replay. Pass it to `openReplay` as its backend; several sessions
 * may share it.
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
  let adapter: GpuAdapterLike | null;
  try {
    adapter = await gpu.requestAdapter({
      powerPreference: options.powerPreference ?? 'high-performance',
    });
  } catch (cause) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `no WebGPU adapter: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  if (adapter === null) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: 'no WebGPU adapter: adapter-unavailable',
    });
  }
  const { features, limits } = projectAdapterCapabilities(
    adapter.features,
    adapter.limits as Readonly<Record<string, unknown>> | undefined,
  );
  const request = normalizeDeviceDescriptor(limits, replayDeviceRequest(tape, features, limits));
  let gpuDevice: GPUDevice;
  try {
    gpuDevice = await adapter.requestDevice(request);
  } catch (cause) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: `the adapter refused the recorded device request: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  let destroyed = false;
  const dispose = () => {
    if (destroyed) return;
    destroyed = true;
    gpuDevice.destroy();
  };
  return ok({
    device: gpuDevice,
    createShaderModule: compileReplayShaderModule,
    gpuDevice,
    dispose,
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
