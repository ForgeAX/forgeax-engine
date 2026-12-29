// Optional browser capabilities exposed to explicit host/tool adapters.
// This module does not inspect build-tool metadata or ambient process state.

import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import {
  installBrowserExecutionBridge,
  installBrowserRemoteBridge,
} from './internal/browser-remote-bridge';

/** Attach the optional recorder to a WebGPU device its kernel owns. */
export async function attachBrowserGpuDeviceRecorder(
  device: GPUDevice,
  surface: GPUCanvasContext | undefined,
): Promise<RecorderAttachment> {
  const { attachGpuDeviceRecorder, installRhiDebugHostHooks } = await import(
    '@forgeax/engine-rhi-debug'
  );
  installRhiDebugHostHooks();
  const attached = await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface });
  if (!attached.ok) throw new Error(attached.error.hint);
  return attached.value;
}

export { installBrowserExecutionBridge, installBrowserRemoteBridge };
