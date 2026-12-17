// @forgeax/engine-rhi-debug/src/recorder/gpu-device -- direct WebGPU device recorder entry.

/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { deriveGpuDeviceCapabilities } from '../capabilities';
import { debugFailure, type RhiDebugError } from '../errors';
import type { RecordableGPUDevice } from '../ray-query';
import { instrumentGpuDevice } from './device';
import { createRecorderSession, type RecorderAttachment, type RecorderOptions } from './session';

/**
 * Records every call made on `device` (including optional wgpu Ray Query extensions
 * `createBlas`, `createTlas`, and `encoder.buildAccelerationStructures`) directly.
 * Attach before the owner creates its first resource so the tape can replay every
 * resource whose creation it observed. Pass the presented `GPUCanvasContext` as
 * `surface` so swapchain passes and presentation color spaces are recorded.
 */
export async function attachGpuDeviceRecorder(
  device: GPUDevice,
  options: RecorderOptions & { readonly surface?: GPUCanvasContext } = {},
): Promise<Result<RecorderAttachment, RhiDebugError>> {
  if (device === null || typeof device !== 'object') {
    return debugFailure('capture-unavailable', {
      stage: 'capture',
      cause: 'attachGpuDeviceRecorder requires a live GPUDevice object',
    });
  }
  const recordedCaps = await deriveGpuDeviceCapabilities(device);
  const recorder = instrumentGpuDevice(device as RecordableGPUDevice, {
    ...(options.surface === undefined ? {} : { surface: options.surface }),
    recordedCaps,
  });
  return ok(createRecorderSession(recorder, options));
}
