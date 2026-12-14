import type { DebugGpuRecorder } from '../recorder';

/** Snapshot the pre-encoding event order, including seeds pruned from the wire artifact. */
export function recordedFrame(recorder: DebugGpuRecorder) {
  const frame = recorder.readFrame();
  if (frame === undefined || 'code' in frame) return frame;
  return {
    events: structuredClone([...frame.prefix, ...frame.events]),
    blobPool: frame.blobPool,
  };
}
