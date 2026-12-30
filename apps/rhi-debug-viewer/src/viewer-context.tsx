import {
  createRhiDebugError,
  encodeTape,
  type FrameTiming,
  type InspectField,
  openReplay,
  type ReadbackSubresource,
  type ReplayBenchmark,
  type ReplayBenchmarkOptions,
  type ReplayComparison,
  type ReplayComparisonOptions,
  type ReplayReadbackResult,
  type ReplaySession,
  RHITAPE_MIME,
  type RhiDebugError,
  replayDeviceRequest,
  type Tape,
  usesAccelerationStructures,
  type WorkInspection,
} from '@forgeax/engine-rhi-debug';
import { err, ok, type Result } from '@forgeax/engine-types';
import { createContext, useContext } from 'react';
import type { InspectWork, ViewerArtifactRef, ViewerModel } from './viewer-model';

export const TBDR_OVERLAP_RATIO_THRESHOLD = 1.3;
export const DEFAULT_BENCHMARK_WARMUP = 2;
export const DEFAULT_BENCHMARK_REPEAT = 5;

export interface ViewerGpuTimingState {
  readonly status: 'idle' | 'measuring' | 'ready' | 'unavailable' | 'error';
  readonly tapeHasTimestamps: boolean;
  readonly timing: FrameTiming | null;
  readonly benchmark?: ReplayBenchmark | null;
  readonly isolate?: boolean;
  readonly error: string | null;
}

/** True when summed pass spans significantly exceed the union frame GPU span (TBDR overlap). */
export function hasTbdrPassOverlap(sumNs: number, unionNs: number): boolean {
  return unionNs > 0 && Number.isFinite(sumNs) && sumNs / unionNs > TBDR_OVERLAP_RATIO_THRESHOLD;
}

/** Project a `ReplayBenchmark` onto `FrameTiming` using union p50 as the authoritative frame total. */
export function benchmarkToFrameTiming(benchmark: ReplayBenchmark): FrameTiming {
  return {
    totalGpuNanoseconds: benchmark.base.frame.union.p50,
    passes: benchmark.passes.map((pass) => ({
      passIndex: pass.passIndex,
      kind: pass.kind,
      label: pass.label,
      workIndices: pass.workIndices,
      gpuNanoseconds: pass.gpu?.p50 ?? null,
    })),
  };
}

export interface DiagnosticsStatusSnapshot {
  readonly playRunning: boolean;
  readonly rhiCapture: boolean;
  readonly source?: 'live-dev' | 'view-play' | 'none';
}

export function tapeContainsTimestamps(tape: Tape | null): boolean {
  if (tape === null) return false;
  for (const event of tape.events) {
    if (event.kind === 'beginRenderPass' || event.kind === 'beginComputePass') {
      if (event.timestampQuerySetHandleId !== undefined) return true;
      const desc = event.desc as { readonly timestampWrites?: unknown } | undefined;
      if (desc?.timestampWrites !== undefined && desc.timestampWrites !== null) return true;
    } else if (event.kind === 'resolveQuerySet') {
      return true;
    }
  }
  return false;
}

export interface ViewerReplay {
  readonly session: ReplaySession | null;
  readonly inspectWork: InspectWork;
  readonly readResource: ReadResource;
  readonly timePasses?: (signal?: AbortSignal) => Promise<Result<FrameTiming, RhiDebugError>>;
  readonly benchmarkPasses?: (
    options?: ReplayBenchmarkOptions,
    signal?: AbortSignal,
  ) => Promise<Result<ReplayBenchmark, RhiDebugError>>;
  readonly compareWith?: (
    candidate: ReplaySession,
    options?: ReplayComparisonOptions,
    signal?: AbortSignal,
  ) => Promise<Result<ReplayComparison, RhiDebugError>>;
  readonly capability: ViewerShellCapability;
  readonly error: RhiDebugError | null;
  readonly dispose: () => Promise<void>;
}

export type ViewerShellCapability =
  | { readonly kind: 'no-webgpu'; readonly message: string }
  | { readonly kind: 'backend-unavailable'; readonly message: string }
  | { readonly kind: 'webgpu'; readonly message: string }
  | { readonly kind: 'core-error'; readonly error: RhiDebugError };

export type ReadResource = (
  resourceId: string,
  subresource?: ReadbackSubresource,
  signal?: AbortSignal,
) => Promise<Result<ReplayReadbackResult, RhiDebugError>>;

export interface ViewerContextValue {
  readonly model: ViewerModel;
  readonly tape: Tape | null;
  readonly inspectWork: InspectWork;
  readonly readResource: ReadResource;
  readonly capability?: ViewerShellCapability;
  readonly gpuTiming?: ViewerGpuTimingState;
  readonly isolatePasses?: boolean;
  readonly setIsolatePasses?: (isolate: boolean) => void;
  readonly measureGpuTiming?: (options?: { readonly isolate?: boolean }) => void;
}

export interface ViewerSelectionSnapshot {
  readonly selectedWorkIndex: number;
  readonly selectedCommandIndex: number;
  readonly selectedEventIndex: number;
  readonly selectedPassIndex: number;
  readonly selectedResourceId: string | null;
  readonly selectedSubresource: ReadbackSubresource | null;
}

/** Stable, read-only browser handoff; replay and layout owners stay private. */
export interface RhiDebugViewerGlobal {
  readonly model: ViewerModel;
  readonly artifactRef: ViewerArtifactRef | null;
  readonly inspectWork: InspectWork;
  readonly readResource: ReadResource;
  readonly capability: ViewerShellCapability;
  readonly selection: ViewerSelectionSnapshot;
}

export const ViewerContext = createContext<ViewerContextValue | null>(null);
export const ViewModelContext = createContext<ViewerModel | null>(null);
export const TapeContext = createContext<Tape | null>(null);

export function viewerShellCapability(error?: RhiDebugError | null): ViewerShellCapability {
  if (error !== undefined && error !== null) return { kind: 'core-error', error };
  if (typeof navigator === 'undefined' || navigator.gpu === undefined)
    return {
      kind: 'no-webgpu',
      message: 'WebGPU is unavailable; structural tape inspection remains available',
    };
  return { kind: 'backend-unavailable', message: 'A WebGPU backend is not connected' };
}

export function viewerNoWebGpuError(): RhiDebugError {
  return {
    ...createRhiDebugError('readback-unsupported', {
      stage: 'readback',
      reason: 'WebGPU is unavailable in this host; viewer structure remains available',
    }),
    hint: 'open the tape in a WebGPU-capable host to inspect pixels',
  };
}

function unavailableReplay(error: RhiDebugError): ViewerReplay {
  // Keep an unavailable backend as a shell capability while retaining the
  // structured core error on the replay for readback/inspection recovery.
  // This prevents no-WebGPU from being flattened into a generic core-error
  // branch and keeps the structural viewer usable.
  const capability =
    error.code === 'readback-unsupported' ? viewerShellCapability() : viewerShellCapability(error);
  return {
    session: null,
    error,
    capability,
    inspectWork: async () => err(error),
    readResource: async () => err(error),
    dispose: async () => {},
  };
}

function activeReplay(session: ReplaySession, releaseBackend: () => void): ViewerReplay {
  let disposal: Promise<void> | undefined;
  return {
    session,
    error: null,
    capability: { kind: 'webgpu', message: 'WebGPU fresh replay backend ready' },
    inspectWork: async (
      workIndex: number,
      fields?: readonly InspectField[],
      signal?: AbortSignal,
    ) => {
      const result = await session.inspectWork(workIndex, fields, signal);
      if (!result.ok) return result;
      return ok(result.value);
    },
    readResource: (resourceId, subresource, signal) =>
      session.readResource(resourceId, subresource, signal),
    timePasses: (signal) => session.timePasses(signal),
    benchmarkPasses: (options, signal) => session.benchmarkPasses(options, signal),
    compareWith: (candidate, options, signal) => session.compareWith(candidate, options, signal),
    dispose: () =>
      (disposal ??= (async () => {
        try {
          await session.dispose();
        } finally {
          releaseBackend();
        }
      })()),
  };
}

const REPLAY_PROXY_OPEN = '/__forgeax-debug/replay/open';
const REPLAY_PROXY_INSPECT_WORK = '/__forgeax-debug/replay/inspect-work';
const REPLAY_PROXY_READ_RESOURCE = '/__forgeax-debug/replay/read-resource';
const REPLAY_PROXY_CLOSE = '/__forgeax-debug/replay/close';

function base64ToUint8Array(base64: string): Uint8Array {
  if (base64.length === 0) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hydrateReadback(value: unknown): ReplayReadbackResult {
  const read = value as Omit<ReplayReadbackResult, 'bytes'> & {
    readonly bytes: string | Uint8Array;
  };
  return {
    ...read,
    bytes: typeof read.bytes === 'string' ? base64ToUint8Array(read.bytes) : read.bytes,
  };
}

function hydrateWorkInspection(value: unknown): WorkInspection {
  const inspection = value as WorkInspection;
  const attachment =
    inspection.attachment === undefined ? undefined : hydrateReadback(inspection.attachment);
  const outputs = inspection.outputs?.map((output) =>
    output.result.ok ? { ...output, result: ok(hydrateReadback(output.result.value)) } : output,
  );
  return {
    ...inspection,
    attachment,
    ...(outputs === undefined ? {} : { outputs }),
  };
}

function proxyRequestError(cause: unknown): RhiDebugError {
  return createRhiDebugError('readback-failed', {
    stage: 'readback',
    cause: cause instanceof Error ? cause.message : String(cause),
  });
}

async function postProxyJson<T>(
  url: string,
  payload: unknown,
  hydrate: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<Result<T, RhiDebugError>> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      ...(signal === undefined ? {} : { signal }),
    });
    const body = (await response.json()) as
      | { readonly ok: true; readonly value: unknown }
      | { readonly ok: false; readonly error: RhiDebugError };
    if (body.ok) return ok(hydrate(body.value));
    return err(body.error ?? proxyRequestError(`proxy request failed (${response.status})`));
  } catch (cause) {
    return err(proxyRequestError(cause));
  }
}

function resolveTapeBytes(tape: Tape, rawBytes?: Uint8Array): Uint8Array | null {
  if (rawBytes !== undefined) return rawBytes;
  if (typeof encodeTape !== 'function') return null;
  const encoded = encodeTape(tape);
  return encoded.ok ? encoded.value : null;
}

export async function openRemoteProxyReplay(
  tape: Tape,
  rawBytes?: Uint8Array,
): Promise<ViewerReplay | null> {
  if (typeof fetch !== 'function') return null;
  const bytes = resolveTapeBytes(tape, rawBytes);
  if (bytes === null) return null;

  let response: Response;
  try {
    response = await fetch(REPLAY_PROXY_OPEN, {
      method: 'POST',
      headers: { 'Content-Type': RHITAPE_MIME ?? 'application/x-forgeax-rhitape' },
      body: bytes.slice().buffer,
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }
  const opened = parsed as { readonly sessionId?: unknown; readonly provider?: unknown };
  if (
    typeof opened.sessionId !== 'string' ||
    (opened.provider !== 'wgpu-native' && opened.provider !== 'dawn')
  ) {
    return null;
  }
  const { sessionId, provider } = opened;
  let disposal: Promise<void> | undefined;
  return {
    session: null,
    error: null,
    capability: { kind: 'webgpu', message: `Native replay proxy ready (${provider})` },
    inspectWork: (workIndex, fields, signal) =>
      postProxyJson(
        REPLAY_PROXY_INSPECT_WORK,
        { sessionId, workIndex, fields },
        hydrateWorkInspection,
        signal,
      ),
    readResource: (resourceId, subresource, signal) =>
      postProxyJson(
        REPLAY_PROXY_READ_RESOURCE,
        { sessionId, resourceId, subresource },
        hydrateReadback,
        signal,
      ),
    dispose: () =>
      (disposal ??= (async () => {
        try {
          await fetch(REPLAY_PROXY_CLOSE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          });
        } catch {
          // Ignore network errors while tearing down a closed or reloaded dev server.
        }
      })()),
  };
}

async function requestBrowserDevice(tape: Tape): Promise<Result<GPUDevice, RhiDebugError>> {
  if (typeof navigator === 'undefined' || navigator.gpu === undefined) {
    return err(viewerNoWebGpuError());
  }
  let adapter: GPUAdapter | null;
  try {
    adapter = await navigator.gpu.requestAdapter();
  } catch (cause) {
    return err(proxyRequestError(cause));
  }
  if (adapter === null) return err(viewerNoWebGpuError());
  try {
    const device = await adapter.requestDevice(
      replayDeviceRequest(
        tape,
        adapter.features,
        adapter.limits as unknown as Readonly<Record<string, number>>,
      ),
    );
    return ok(device);
  } catch (cause) {
    return err(proxyRequestError(cause));
  }
}

export async function openViewerReplay(tape: Tape, rawBytes?: Uint8Array): Promise<ViewerReplay> {
  let proxyAttempt: Promise<ViewerReplay | null> | undefined;
  const tryProxy = () => (proxyAttempt ??= openRemoteProxyReplay(tape, rawBytes));
  const needsRayQuery =
    typeof usesAccelerationStructures === 'function' && usesAccelerationStructures(tape);
  if (needsRayQuery) {
    const remote = await tryProxy();
    if (remote !== null) return remote;
  }

  const deviceResult = await requestBrowserDevice(tape);
  if (!deviceResult.ok) {
    return (await tryProxy()) ?? unavailableReplay(deviceResult.error);
  }
  const device = deviceResult.value;

  try {
    const session = await openReplay(tape, device);
    if (!session.ok) {
      device.destroy();
      if (session.error.code === 'replay-capability-mismatch') {
        const remote = await tryProxy();
        if (remote !== null) return remote;
      }
      return unavailableReplay(session.error);
    }
    return activeReplay(session.value, () => device.destroy());
  } catch (cause) {
    device.destroy();
    throw cause;
  }
}

export function useViewerContext(): ViewerContextValue | null {
  return useContext(ViewerContext);
}

export function useViewModel(): ViewerModel | null {
  const viewerContext = useContext(ViewerContext);
  const viewModel = useContext(ViewModelContext);
  return viewerContext?.model ?? viewModel;
}

export function useTape(): Tape | null {
  const viewerContext = useContext(ViewerContext);
  const tapeContext = useContext(TapeContext);
  const tape = viewerContext?.tape ?? tapeContext;
  return tape !== null && 'header' in tape ? tape : null;
}

export function useInspectWork(): InspectWork | null {
  return useContext(ViewerContext)?.inspectWork ?? null;
}

export function useReadResource(): ReadResource | null {
  return useContext(ViewerContext)?.readResource ?? null;
}

export function useViewerCapability(): ViewerShellCapability {
  const value = useContext(ViewerContext);
  return value?.capability ?? viewerShellCapability();
}
