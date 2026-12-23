import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import { buildFrameModel, type WorkEntry } from '../frame-model';
import { buildTapeIndex, type TapeIndex } from '../protocol/tape-index';
import type { Tape } from '../protocol/types';
import type { BatchReadRequest, BatchReadResults } from './batch';
import type { ReplayExecutionContext } from './execute';
import type { ReadbackSubresource, ReplayReadbackResult } from './readback';
import {
  type InspectField,
  type ReplaySession,
  retainedReplayHandles,
  type WorkInspection,
  type WorkOutput,
  type WorkOutputRead,
  workOutputs,
} from './session';
import {
  closedPasses,
  type ReplayRunOptions,
  type SteadyEntry,
  type TimedReplay,
  type TimingHost,
  timedReplay,
  timeReplayPasses,
} from './timing';
import { benchmarkReplayPasses } from './timing-bench';
import { compareReplays, registerTimingHost } from './timing-compare';

export interface ReplayDriverTimedRunOptions {
  readonly isolate?: boolean;
  readonly skipPassIndices?: readonly number[];
  readonly skipEventIndices?: readonly number[];
  readonly steady?: boolean;
}

export interface ReplayDriverTimedTicks {
  readonly periodNanoseconds: number;
  readonly ticks: BigUint64Array;
}

export interface ReplayDriver {
  readonly generation: () => number;
  readonly ensureWork?: (
    workIndex: number,
    signal?: AbortSignal,
  ) => Promise<Result<void, RhiDebugError>>;
  readonly enterSteady?: () => Promise<Result<SteadyEntry, RhiDebugError>>;
  readonly leaveSteady?: () => Result<void, RhiDebugError>;
  readonly readAtWorks: (
    requests: readonly BatchReadRequest[],
    signal?: AbortSignal,
  ) => Promise<Result<BatchReadResults, RhiDebugError>>;
  readonly replayTimedTicks: (
    options: ReplayDriverTimedRunOptions,
    signal?: AbortSignal,
  ) => Promise<Result<ReplayDriverTimedTicks, RhiDebugError>>;
  readonly dispose: () => Promise<Result<void, RhiDebugError>>;
}

function positionError(requested: number, available: number): Result<never, RhiDebugError> {
  return debugFailure('replay-position-invalid', { requested, available });
}

function abortedRead(): Result<never, RhiDebugError> {
  return debugFailure('readback-failed', { stage: 'readback', cause: 'readback was aborted' });
}

function withSelectedWork(
  read: Result<ReplayReadbackResult, RhiDebugError>,
  workIndex: number,
): Result<ReplayReadbackResult, RhiDebugError> {
  if (!read.ok) return read;
  return ok({
    ...read.value,
    provenance: { ...read.value.provenance, selectedWorkIndex: workIndex },
  });
}

function selectPrimaryOutputIndex(outputs: readonly WorkOutput[]): number {
  const colorIdx = outputs.findIndex((o) => o.role === 'color');
  if (colorIdx >= 0) return colorIdx;
  const depthIdx = outputs.findIndex((o) => o.role === 'depth');
  if (depthIdx >= 0) return depthIdx;
  return outputs.findIndex((o) => o.role === 'storage-texture');
}

async function inspectOutputsAndAttachment(
  driver: ReplayDriver,
  workIndex: number,
  outputs: readonly WorkOutput[],
  wantPixels: boolean,
  wantOutputs: boolean,
  signal?: AbortSignal,
): Promise<
  Result<
    {
      readonly attachment: ReplayReadbackResult | undefined;
      readonly outputReads: readonly WorkOutputRead[] | undefined;
    },
    RhiDebugError
  >
> {
  if (!wantPixels && !wantOutputs) {
    if (driver.ensureWork !== undefined) {
      const valid = await driver.ensureWork(workIndex, signal);
      if (!valid.ok) return valid;
    }
    return ok({ attachment: undefined, outputReads: undefined });
  }
  const primaryIdx = selectPrimaryOutputIndex(outputs);
  if (wantPixels && !wantOutputs) {
    const selected = primaryIdx >= 0 ? outputs[primaryIdx] : undefined;
    if (selected === undefined) {
      return debugFailure('readback-unsupported', {
        stage: 'readback',
        reason: 'work has no color, depth or storage texture output',
      });
    }
    const batch = await driver.readAtWorks([selected.request], signal);
    if (!batch.ok) return batch;
    const first = batch.value[0];
    if (first === undefined) return abortedRead();
    const tagged = withSelectedWork(first, workIndex);
    if (!tagged.ok) return tagged;
    return ok({ attachment: tagged.value, outputReads: undefined });
  }

  const requests = outputs.map((o) => o.request);
  let slotResults: BatchReadResults = [];
  if (requests.length > 0) {
    const batch = await driver.readAtWorks(requests, signal);
    if (!batch.ok) return batch;
    slotResults = batch.value;
  } else if (driver.ensureWork !== undefined) {
    const valid = await driver.ensureWork(workIndex, signal);
    if (!valid.ok) return valid;
  }

  const outputReads: WorkOutputRead[] = outputs.map(({ request: _req, ...meta }, idx) => {
    const slot = slotResults[idx] ?? abortedRead();
    return { ...meta, result: withSelectedWork(slot, workIndex) };
  });

  if (!wantPixels) {
    return ok({ attachment: undefined, outputReads });
  }
  const primaryRead = primaryIdx >= 0 ? outputReads[primaryIdx]?.result : undefined;
  if (primaryRead === undefined) {
    return debugFailure('readback-unsupported', {
      stage: 'readback',
      reason: 'work has no color, depth or storage texture output',
    });
  }
  if (!primaryRead.ok) return primaryRead;
  return ok({ attachment: primaryRead.value, outputReads });
}

function projectInspectionFields(
  workIndex: number,
  eventIndex: number,
  passIndex: number,
  modelWork: WorkEntry,
  fields: readonly InspectField[] | undefined,
  attachment: ReplayReadbackResult | undefined,
  outputReads: readonly WorkOutputRead[] | undefined,
): WorkInspection {
  const wantBindings = fields?.includes('bindings') === true;
  return {
    workIndex,
    eventIndex,
    passIndex,
    attachment,
    ...(outputReads === undefined ? {} : { outputs: outputReads }),
    ...(fields?.includes('pipeline') ? { pipeline: modelWork.pipeline } : {}),
    ...(wantBindings
      ? {
          bindings: modelWork.bindings,
          vertexBuffers: modelWork.vertexBuffers,
          indexBuffer: modelWork.indexBuffer,
          shaders: modelWork.pipeline.shaders,
          resourceIds: modelWork.bindings
            .map((b) => b.resourceId)
            .filter((id): id is string => id !== null),
        }
      : {}),
  };
}

function createDriverTimingHost(
  tape: Tape,
  index: TapeIndex,
  retained: ReadonlySet<string>,
  driver: ReplayDriver,
): TimingHost {
  const closed = closedPasses(index);
  const contextStub = { tape } as unknown as ReplayExecutionContext;
  let steadyActive = false;
  return {
    context: contextStub,
    index,
    retained,
    reset: async () => ok(undefined),
    ...(driver.enterSteady === undefined
      ? {}
      : {
          async enterSteady() {
            const entered = await driver.enterSteady?.();
            if (entered === undefined) {
              return ok({ steady: false, reason: 'driver has no steady restore' });
            }
            if (entered.ok && entered.value.steady) {
              steadyActive = true;
            }
            return entered;
          },
          leaveSteady() {
            steadyActive = false;
            return driver.leaveSteady?.() ?? ok(undefined);
          },
        }),
    async replayTimedFrame(
      options: ReplayRunOptions,
      signal?: AbortSignal,
    ): Promise<Result<TimedReplay, RhiDebugError>> {
      if (signal?.aborted) return abortedRead();
      const timed = await driver.replayTimedTicks(
        {
          steady: steadyActive,
          ...(options.isolate ? { isolate: true } : {}),
          ...(options.skip?.passIndices ? { skipPassIndices: options.skip.passIndices } : {}),
          ...(options.skip?.events ? { skipEventIndices: [...options.skip.events] } : {}),
        },
        signal,
      );
      if (!timed.ok) return timed;
      const skipped = new Set(options.skip?.passIndices ?? []);
      return ok(timedReplay(timed.value.ticks, closed, skipped, timed.value.periodNanoseconds));
    },
  };
}

export function openDriverReplay(
  tape: Tape,
  driver: ReplayDriver,
): Result<ReplaySession, RhiDebugError> {
  const index = buildTapeIndex(tape);
  const model = buildFrameModel(tape);
  const retained = retainedReplayHandles(tape);
  const host = createDriverTimingHost(tape, index, retained, driver);
  let disposed = false;

  const readSingle = async (
    resourceId: string,
    workIndex: number | undefined,
    subresource: ReadbackSubresource | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Result<ReplayReadbackResult, RhiDebugError>> => {
    if (disposed) {
      return positionError(workIndex ?? -1, workIndex === undefined ? 0 : index.works.length);
    }
    if (signal?.aborted) return abortedRead();
    const req: BatchReadRequest = {
      resourceId,
      ...(workIndex === undefined ? {} : { workIndex }),
      ...(subresource === undefined ? {} : { subresource }),
    };
    const batch = await driver.readAtWorks([req], signal);
    if (!batch.ok) return batch;
    return batch.value[0] ?? abortedRead();
  };

  const session: ReplaySession = {
    get generation() {
      return driver.generation();
    },
    async inspectWork(workIndex, fields, signal) {
      if (disposed || signal?.aborted) return positionError(workIndex, index.works.length);
      const work = index.works[workIndex];
      const modelWork = model.works[workIndex];
      if (work === undefined || modelWork === undefined) {
        return positionError(workIndex, index.works.length);
      }
      const outputs = workOutputs(modelWork);
      const reads = await inspectOutputsAndAttachment(
        driver,
        work.workIndex,
        outputs,
        fields?.includes('pixels') === true,
        fields?.includes('outputs') === true,
        signal,
      );
      if (!reads.ok) return reads;
      return ok(
        projectInspectionFields(
          work.workIndex,
          work.eventIndex,
          work.passIndex,
          modelWork,
          fields,
          reads.value.attachment,
          reads.value.outputReads,
        ),
      );
    },
    readResource(resourceId, subresource, signal) {
      return readSingle(resourceId, undefined, subresource, signal);
    },
    readResourceAtWork(resourceId, workIndex, subresource, signal) {
      return readSingle(resourceId, workIndex, subresource, signal);
    },
    async readAtWorks(requests, signal) {
      if (disposed) return positionError(-1, 0);
      if (signal?.aborted) return abortedRead();
      return driver.readAtWorks(requests, signal);
    },
    timePasses(signal) {
      if (disposed) return Promise.resolve(positionError(-1, 0));
      return timeReplayPasses(host, signal);
    },
    benchmarkPasses(options, signal) {
      if (disposed) return Promise.resolve(positionError(-1, 0));
      return benchmarkReplayPasses(host, options, signal);
    },
    compareWith(candidate, options, signal) {
      if (disposed) return Promise.resolve(positionError(-1, 0));
      return compareReplays(session, candidate, options, signal);
    },
    async dispose() {
      if (disposed) return ok(undefined);
      disposed = true;
      return driver.dispose();
    },
  };

  registerTimingHost(session, host);
  return ok(session);
}
