import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isNativeRenderKernelAvailable,
  openNativeRhiReplaySession,
} from '@forgeax/engine-render-kernel/native';
import {
  createRhiDebugError,
  requestReplayBackend,
  tapeDigest,
  usesAccelerationStructures,
  type V7Tape,
} from '@forgeax/engine-rhi-debug';
import { err } from '@forgeax/engine-types';
import { nodeGpu } from '../node-gpu.js';
import type { CommandResult } from '../types.js';
import { completeCommand, failCommand, rejectCommand } from '../types.js';
import { tapeFromKernelJournal } from './kernel-journal.js';
import {
  type ArtifactRef,
  coreError,
  type OpenedReplayLease,
  type RhiDebugOperationContext,
  type RhiDebugOperationInput,
  type RhiDebugOperationName,
  type RhiDebugOperationOutput,
  type RhiDiffInput,
  type RhiInspectInput,
  type RhiReadInput,
  type RhiTimingInput,
  runRhiDebugOperation,
} from './operations.js';
import type {
  HostLoadPhase,
  HostLoadSample,
  ReplayAdapterInfo,
  TimestampQuantization,
} from './timing-environment.js';

export const RHI_REPLAY_PROVIDER_ENV = 'FORGEAX_RHI_REPLAY_PROVIDER';

type ProviderResult = CommandResult<GPU>;

function requestedReplayProvider(): 'auto' | 'native' | 'dawn' {
  const raw = process.env[RHI_REPLAY_PROVIDER_ENV]?.trim().toLowerCase();
  if (raw === 'native') return 'native';
  if (raw === 'dawn') return 'dawn';
  return 'auto';
}

/**
 * The replay `GPU` from the shared Node Dawn provider. Dawn has no acceleration
 * structures, so when Dawn is forced or the native runtime addon is absent on a
 * tape that builds them, fail at provider admission with an actionable hint.
 */
async function replayGpu(tape: V7Tape): Promise<ProviderResult> {
  const unavailable = (expected: string, hint: string, cause: string): ProviderResult =>
    failCommand('replay-backend-unavailable', expected, hint, { stage: 'provider', cause });
  if (usesAccelerationStructures(tape)) {
    return unavailable(
      'a replay provider with hardware Ray Query for a tape that builds acceleration structures',
      'Dawn has no acceleration structures; build @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`) or unset FORGEAX_RHI_REPLAY_PROVIDER=dawn so native wgpu replay is used.',
      'tape builds acceleration structures; the Dawn provider cannot replay them',
    );
  }
  const gpu = await nodeGpu();
  return gpu.ok ? gpu : unavailable(gpu.error.expected, gpu.error.hint, gpu.error.cause);
}

function openNativeReplayLease(
  tapeBytes: Uint8Array,
  tape: V7Tape,
): CommandResult<OpenedReplayLease> {
  if (!isNativeRenderKernelAvailable()) {
    return failCommand(
      'replay-backend-unavailable',
      'a loadable @forgeax/engine-native-runtime addon for native .rhitape v7 replay',
      'Build @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`) or point FORGEAX_NATIVE_ADDON_PATH at forgeax-native.<platform>-<arch>.node.',
      {
        stage: 'provider',
        cause: 'native runtime addon is unavailable for native RHI tape replay',
      },
    );
  }
  const opened = openNativeRhiReplaySession(tapeBytes, { decodedTape: tape });
  if (!opened.ok) {
    if (opened.error.code === 'replay-capability-mismatch') {
      return failCommand(
        'replay-backend-unavailable',
        'a native replay wgpu device satisfying the recorded tape capabilities',
        opened.error.detail.cause,
        { stage: 'device', cause: opened.error.detail.cause },
      );
    }
    return rejectCommand(coreError(opened.error));
  }
  const { session, info } = opened.value;
  const adapterInfo: ReplayAdapterInfo = {
    vendor: info.adapterVendor,
    architecture: info.adapterBackend,
    device: info.adapterDevice,
    description: `${info.adapterName} (${info.adapterBackend}, ${info.adapterType})`,
  };
  const timestampQuantization: TimestampQuantization = 'disabled';
  return completeCommand({
    session,
    byteLength: tapeBytes.byteLength,
    adapterInfo,
    timestampQuantization,
    async close() {
      await session.dispose();
    },
  });
}

function run(command: string, args: readonly string[], timeout = 3000): Promise<string | null> {
  return new Promise((resolveRun) => {
    execFile(command, args, { timeout, encoding: 'utf8' }, (error, stdout) =>
      resolveRun(error === null ? stdout : null),
    );
  });
}

/** macOS IOAccelerator "Device Utilization %"; null where unreadable. */
async function gpuUtilizationPercent(): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  const out = await run('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']);
  const values = [...(out ?? '').matchAll(/"Device Utilization %"=(\d+)/g)].map((m) =>
    Number(m[1]),
  );
  return values.length === 0 ? null : Math.max(...values);
}

const LOAD_SAMPLES = 4;
const LOAD_SAMPLE_INTERVAL_MS = 500;

export async function sampleHostLoad(phase: HostLoadPhase): Promise<HostLoadSample> {
  const samples: (number | null)[] = [];
  for (let i = 0; i < LOAD_SAMPLES; i += 1) {
    if (i > 0) await new Promise((wake) => setTimeout(wake, LOAD_SAMPLE_INTERVAL_MS));
    const value = await gpuUtilizationPercent();
    samples.push(value);
    if (value === null || (phase === 'after' && value === 0)) break;
  }
  const known = samples.filter((value): value is number => value !== null);
  const gpu =
    known.length === 0 ? null : phase === 'before' ? Math.max(...known) : Math.min(...known);
  const load1 = process.platform === 'win32' ? null : (loadavg()[0] ?? null);
  return { at: new Date().toISOString(), load1, gpuUtilizationPercent: gpu };
}

/** Git revision and dirty state of the checkout this devkit runs from, plus the runtime. */
export async function buildIdentity(): Promise<Record<string, string | number | boolean>> {
  const here = dirname(fileURLToPath(import.meta.url));
  const revision = (await run('git', ['-C', here, 'rev-parse', 'HEAD']))?.trim();
  const status = await run('git', ['-C', here, 'status', '--porcelain', '--untracked-files=no']);
  const mode = requestedReplayProvider();
  return {
    ...(revision === undefined || revision === '' ? {} : { revision }),
    ...(status === null ? {} : { dirty: status.trim() !== '' }),
    provider: mode === 'native' ? 'native-wgpu' : 'dawn',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

function adapterInfoOf(info: GPUAdapterInfo | undefined): ReplayAdapterInfo | undefined {
  if (info === undefined) return undefined;
  return {
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
  };
}

function replayBackendFailure(stage: 'adapter' | 'device', hint: string) {
  return failCommand(
    'replay-backend-unavailable',
    stage === 'adapter'
      ? 'a fresh replay WebGPU adapter'
      : 'a fresh replay WebGPU device satisfying the recorded tape',
    hint,
    { stage, cause: hint },
  );
}

export function createCliRhiDebugOperationContext(): RhiDebugOperationContext {
  return {
    sampleHostLoad,
    buildIdentity,
    captureFrame: async () =>
      err(
        createRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause:
            'the standalone CLI has no live App capture provider; start a recorder-enabled live host and invoke its rhiCapture root',
        }),
      ),
    tapeFromKernelJournal,
    async readArtifact(artifact: ArtifactRef) {
      if (artifact.path === undefined)
        return failCommand(
          'artifact-path-missing',
          'ArtifactRef.path to identify a readable .rhitape file',
          'Pass the path returned by the capture host together with its digest.',
          { digest: artifact.digest },
        );
      try {
        return { ok: true as const, value: new Uint8Array(await readFile(artifact.path)) };
      } catch (cause) {
        return failCommand(
          'artifact-read-failed',
          'the ArtifactRef path to be readable',
          'Check the tape path and recapture if the artifact was removed.',
          { path: artifact.path, reason: cause instanceof Error ? cause.message : String(cause) },
        );
      }
    },
    async writeFile(path: string, bytes: Uint8Array) {
      const target = resolve(path);
      try {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
        return { ok: true as const, value: target };
      } catch (cause) {
        return failCommand(
          'artifact-write-failed',
          'the PNG output path to be writable',
          'Choose a writable image.png path.',
          { path: target, reason: cause instanceof Error ? cause.message : String(cause) },
        );
      }
    },
    async openReplaySession(tapeBytes: Uint8Array, tape: V7Tape) {
      const mode = requestedReplayProvider();
      if (mode === 'dawn') return undefined;
      if (mode === 'native' || usesAccelerationStructures(tape)) {
        return openNativeReplayLease(tapeBytes, tape);
      }
      return undefined;
    },
    async createReplayBackend(tape: V7Tape) {
      const provider = await replayGpu(tape);
      if (!provider.ok) return provider;
      let info: GPUAdapterInfo | undefined;
      const backend = await requestReplayBackend(tape, {
        async requestAdapter(options) {
          const selected = await provider.value.requestAdapter(options);
          info = selected?.info;
          return selected;
        },
      });
      if (!backend.ok) {
        return replayBackendFailure(info === undefined ? 'adapter' : 'device', backend.error.hint);
      }
      const adapterInfo = adapterInfoOf(info);
      const timestampQuantization: TimestampQuantization = 'disabled';
      return {
        ok: true as const,
        value: {
          device: backend.value.device,
          createShaderModule: backend.value.createShaderModule,
          timestampQuantization,
          ...(adapterInfo === undefined ? {} : { adapterInfo }),
          release: backend.value.dispose,
        },
      };
    },
  };
}

/** Resolve a file once, then retain its identity throughout decoding and replay. */
export async function runCliRhiDebugOperation<
  N extends Exclude<RhiDebugOperationName, 'rhi.capture'>,
>(
  name: N,
  input: Omit<RhiInspectInput, 'artifact' | 'workIndex'> &
    Partial<Omit<RhiReadInput, 'artifact'>> &
    Partial<Omit<RhiTimingInput, 'artifact' | 'compare'>> &
    Partial<Omit<RhiDiffInput, 'artifact' | 'compare'>> & {
      readonly artifact: string;
      readonly digest?: string;
      readonly workIndex?: number;
      /** `rhi timing` / `rhi diff` baseline tape path. */
      readonly compare?: string;
    },
): Promise<CommandResult<RhiDebugOperationOutput<N>>> {
  const context = createCliRhiDebugOperationContext();
  const files = new Map<string, CommandResult<Uint8Array>>();
  const resolveRef = async (
    path: string,
    digest: string | undefined,
  ): Promise<CommandResult<ArtifactRef>> => {
    const source: ArtifactRef = { kind: 'rhi-tape', source: 'cli', path, digest: digest ?? '' };
    const bytes = files.get(path) ?? (await context.readArtifact(source));
    if (!bytes.ok) return bytes;
    files.set(path, bytes);
    return { ok: true, value: { ...source, digest: digest ?? tapeDigest(bytes.value) } };
  };
  const artifact = await resolveRef(input.artifact, input.digest);
  if (!artifact.ok) return artifact;
  const compare =
    input.compare === undefined ? undefined : await resolveRef(input.compare, undefined);
  if (compare !== undefined && !compare.ok) return compare;
  const resolved = {
    ...input,
    artifact: artifact.value,
    ...(compare === undefined ? {} : { compare: compare.value }),
  };
  return runRhiDebugOperation(name, resolved as RhiDebugOperationInput<N>, {
    ...context,
    readArtifact: async (ref) =>
      (ref.path === undefined ? undefined : files.get(ref.path)) ?? context.readArtifact(ref),
  });
}
