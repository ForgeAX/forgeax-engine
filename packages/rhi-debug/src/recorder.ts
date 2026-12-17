// @forgeax/engine-rhi-debug/src/recorder -- internal recorder seam.

export type { DebugGpuRecorder } from './recorder/core';
export { PER_EVENT_OVERHEAD, TAPE_FORMAT_VERSION } from './recorder/core';
export { type InstrumentGpuDeviceOptions, instrumentGpuDevice } from './recorder/device';
export { attachGpuDeviceRecorder } from './recorder/gpu-device';
export type {
  CaptureFrameOptions,
  EncodedTape,
  RecorderAttachment,
  RecorderOptions,
} from './recorder/session';
export { createRecorderSession } from './recorder/session';
