import { definePlugin } from '@forgeax/engine-plugin/core';
import { registerRhiDebugHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { uploadTape } from './browser.js';
import { createRhiDebugError, type RhiDebugErrorCode } from './errors.js';
import { decodeTape } from './protocol/codec.js';
import { buildTapeIndex } from './protocol/tape-index.js';
import { attachGpuDeviceRecorder } from './recorder/gpu-device.js';
import {
  createKernelJournalRecorder,
  type KernelJournalReader,
} from './recorder/kernel-journal.js';
import { tapeArtifact } from './recorder/session.js';
import { requestReplayBackend } from './replay/gpu.js';
import { openReplay } from './replay/session.js';
import { decodeToRgba8 } from './texel-decode.js';

/** Register RHI Debug runtime hooks for decoupled App hosts and Workers. */
export function installRhiDebugHostHooks(): void {
  registerRhiDebugHostHooks({
    attachGpuDeviceRecorder: (device, options) => attachGpuDeviceRecorder(device, options),
    createKernelJournalRecorder: (read) => createKernelJournalRecorder(read as KernelJournalReader),
    createRhiDebugError: (code, detail) =>
      createRhiDebugError(code as RhiDebugErrorCode, detail as never),
    uploadTape: (artifact, options) => uploadTape(artifact as never, options as never),
    tapeArtifact: (bytes) => tapeArtifact([bytes]),
    buildTapeIndex: (tape) => buildTapeIndex(tape as never),
    decodeTape: (bytes) => decodeTape(bytes),
    decodeToRgba8: (bytes, format, width, height) =>
      decodeToRgba8(bytes, format as never, width, height) ?? undefined,
    openReplay: (tape, backend) => openReplay(tape as never, backend as never),
    requestReplayBackend: (tape, gpu) => requestReplayBackend(tape as never, gpu),
  });
}

/** Opt-in RHI frame capture and diagnostics plugin descriptor. */
export function rhiDebugPlugin() {
  return definePlugin(
    {
      id: 'forgeax:rhi-debug',
      displayName: 'RHI Debug Capture',
      realm: 'host',
      capabilities: ['webgpu'],
      origin: 'engine',
      summary: 'Enables GPU frame capture, kernel journal recording, and tape upload.',
    },
    {
      name: 'rhi-debug',
      apply() {
        installRhiDebugHostHooks();
      },
    },
  );
}
