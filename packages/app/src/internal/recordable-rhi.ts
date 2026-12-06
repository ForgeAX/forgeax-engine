import type { RendererOptions, RhiBackendInstrumentation } from '@forgeax/engine-render';
import { loadRhiPack } from '@forgeax/engine-render/internal/backend-contract';
import type { RhiDevice, RhiInstance } from '@forgeax/engine-rhi';
import {
  attachRecorder,
  type CreateShaderModuleFn,
  type RecorderAttachment,
  replayDeviceRequest,
  type V7Tape,
} from '@forgeax/engine-rhi-debug';
import * as rhiWebgpu from '@forgeax/engine-rhi-webgpu';
import type { Result } from '@forgeax/engine-types';
import { createRhiInstrumentation } from './rhi-capture';

/** Select a usable backend before an explicit recorder RHI disables fallback. */
export async function recordableBackend(
  rendererOpts: Pick<RendererOptions, 'rhi'> = {},
): Promise<Parameters<typeof attachRecorder>[0]> {
  const nav = globalThis as { readonly navigator?: { readonly gpu?: unknown } };
  const explicitRhi = rendererOpts.rhi;
  let nativeAdapter =
    explicitRhi === undefined && nav.navigator?.gpu !== undefined
      ? await rhiWebgpu.requestAdapter()
      : undefined;
  const realBackend = (explicitRhi !== undefined
    ? { rhi: explicitRhi, ...explicitRhi }
    : nativeAdapter?.ok
      ? rhiWebgpu
      : await import('@forgeax/engine-rhi-wgpu')) as unknown as Record<string, unknown>;
  if (
    explicitRhi === undefined &&
    !nativeAdapter?.ok &&
    typeof realBackend.ensureReady === 'function'
  )
    await (realBackend.ensureReady as () => Promise<unknown>)();
  const pack = loadRhiPack(realBackend);
  if (pack.createShaderModule === undefined)
    throw new Error('RHI-debug requires a backend createShaderModule capability');
  return {
    ...pack,
    // Consume the startup probe once; recovery requests a fresh adapter.
    rhi: nativeAdapter?.ok
      ? {
          ...pack.rhi,
          requestAdapter: async (...args) => {
            const initialAdapter = nativeAdapter;
            nativeAdapter = undefined;
            return initialAdapter ?? pack.rhi.requestAdapter(...args);
          },
        }
      : pack.rhi,
    createShaderModule: pack.createShaderModule,
    ...(pack.createShaderModuleImmediate === undefined
      ? {}
      : { createShaderModuleImmediate: pack.createShaderModuleImmediate }),
  };
}

/** Attach the concrete RHI recorder in Worker or preview realms. */
export async function attachWorkerRhiRecorder(): Promise<RecorderAttachment> {
  const attached = attachRecorder(await recordableBackend());
  if (!attached.ok) throw attached.error;
  return attached.value;
}

export interface BrowserRhiDebugRuntime {
  readonly rhi: RhiInstance;
  readonly attachment: RecorderAttachment;
  readonly createReplayDevice: (tape: V7Tape) => Promise<Result<RhiDevice, unknown>>;
  readonly createShaderModule: CreateShaderModuleFn;
  readonly rhiInstrumentation: RhiBackendInstrumentation;
}

/** Assemble the preview recorder and fresh-device replay helper over the shared recordable backend. */
export async function createBrowserRhiDebugRuntime(): Promise<BrowserRhiDebugRuntime> {
  const backend = await recordableBackend();
  const attached = attachRecorder(backend);
  if (!attached.ok) throw new Error(attached.error.hint);
  const attachment = attached.value;
  return {
    rhi: attachment.backend.rhi,
    attachment,
    createShaderModule: backend.createShaderModule,
    rhiInstrumentation: createRhiInstrumentation(attachment),
    createReplayDevice: async (tape) => {
      const adapter = await backend.rhi.requestAdapter();
      if (!adapter.ok) return adapter;
      return adapter.value.requestDevice(
        replayDeviceRequest(tape, adapter.value.features, adapter.value.limits),
      );
    },
  };
}
