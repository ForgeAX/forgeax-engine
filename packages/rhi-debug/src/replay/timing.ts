/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import type { TapeIndex } from '../protocol/tape-index';
import type { RhiCallEvent } from '../protocol/types';
import { deviceTimestampPeriodNanoseconds, type RecordableGPUCommandEncoder } from '../ray-query';
import { eventFailure, executeEvent, type ReplayExecutionContext } from './execute';
import { isRetainedCreate } from './prefix';
import { readReplayResource } from './readback';
import { passLabel, type ReplaySkipPlan } from './timing-plan';
import type { TimedInterval } from './timing-stats';
import type { SteadyRestoreSummary } from './timing-steady';

interface ReplayIsolation {
  readonly segments: Map<string, GPUCommandBuffer[]>;
}

function isEncoderDebugEvent(event: RhiCallEvent): boolean {
  return (
    event.kind === 'pushDebugGroup' ||
    event.kind === 'popDebugGroup' ||
    event.kind === 'insertDebugMarker'
  );
}

function splitEncoder(
  context: ReplayExecutionContext,
  isolation: ReplayIsolation,
  cmdHandleId: string,
  event: RhiCallEvent,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  let finished: GPUCommandBuffer;
  try {
    finished = encoder.value.finish();
  } catch (cause) {
    return eventFailure(eventIndex, event, 'finish', cause);
  }
  let next: RecordableGPUCommandEncoder;
  try {
    next = context.device.createCommandEncoder({}) as RecordableGPUCommandEncoder;
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
  const segments = isolation.segments.get(cmdHandleId) ?? [];
  segments.push(finished);
  isolation.segments.set(cmdHandleId, segments);
  return context.table.set(
    cmdHandleId,
    { kind: 'command', value: next },
    context.table.get(cmdHandleId)?.descriptor,
  );
}

async function submitIsolated(
  context: ReplayExecutionContext,
  isolation: ReplayIsolation,
  event: Extract<RhiCallEvent, { kind: 'submit' }>,
  eventIndex: number,
): Promise<Result<void, RhiDebugError>> {
  for (const id of event.cmdHandleIds) {
    const last = context.table.require(id, 'command-buffer', eventIndex, event.kind);
    if (!last.ok) return last;
    const buffers = [...(isolation.segments.get(id) ?? []), last.value];
    isolation.segments.delete(id);
    for (const buffer of buffers) {
      try {
        context.queue.submit([buffer]);
      } catch (cause) {
        return eventFailure(eventIndex, event, 'submit', cause);
      }
      await context.queue.onSubmittedWorkDone();
    }
  }
  return ok(undefined);
}

export interface PassTiming {
  readonly passIndex: number;
  readonly kind: 'render' | 'compute';
  readonly label: string | null;
  readonly workIndices: readonly number[];
  readonly gpuNanoseconds: number | null;
}

export interface FrameTiming {
  readonly passes: readonly PassTiming[];
  readonly totalGpuNanoseconds: number;
}

export type SteadyEntry =
  | { readonly steady: true; readonly summary: SteadyRestoreSummary }
  | { readonly steady: false; readonly reason: string };

export interface TimingHost {
  readonly context: ReplayExecutionContext;
  readonly index: TapeIndex;
  readonly retained: ReadonlySet<string>;
  reset(): Promise<Result<void, RhiDebugError>>;
  enterSteady?(): Promise<Result<SteadyEntry, RhiDebugError>>;
  leaveSteady?(): Result<void, RhiDebugError>;
  keep?(handleId: string): void;
  replayTimedFrame?(
    options: ReplayRunOptions,
    signal?: AbortSignal,
  ): Promise<Result<TimedReplay, RhiDebugError>>;
}

type PassBegin = Extract<RhiCallEvent, { kind: 'beginRenderPass' | 'beginComputePass' }>;

export interface ReplayRunOptions {
  readonly isolate?: boolean;
  readonly skip?: ReplaySkipPlan;
}

export type MissingTimestampReason = 'unwritten' | 'zero' | 'inverted';

export interface MissingTimestamp {
  readonly slot: number;
  readonly reason: MissingTimestampReason;
}

export interface TimedReplay {
  readonly intervals: readonly (TimedInterval | null)[];
  readonly missing: readonly MissingTimestamp[];
}

interface EventPlan {
  readonly slotByBegin: ReadonlyMap<number, number>;
  readonly skip: ReadonlySet<number>;
  readonly isolation: ReplayIsolation | undefined;
  readonly splitBefore: ReadonlyMap<number, string>;
  readonly splitAfter: ReadonlyMap<number, string>;
}

export const QUERIES_PER_SET = 4096;
const QUERY_RESOLVE_COPY_SRC = 0x200 | 0x4;
const TIMING_ID = 'replay:timing';

export function closedPasses(index: TapeIndex): TapeIndex['passes'] {
  return index.passes.filter((pass) => pass.endEventIndex !== undefined);
}

export async function timeReplayPasses(
  host: TimingHost,
  signal?: AbortSignal,
): Promise<Result<FrameTiming, RhiDebugError>> {
  const replay = await replayTimedFrame(host, {}, signal);
  if (!replay.ok) return replay;
  let total = 0;
  const timed = closedPasses(host.index).map((pass, slot): PassTiming => {
    const interval = replay.value.intervals[slot] ?? null;
    const nanoseconds = interval === null ? null : interval.end - interval.begin;
    total += nanoseconds ?? 0;
    return {
      passIndex: pass.passIndex,
      kind: pass.kind,
      label: passLabel(host.context.tape, pass.beginEventIndex, host.index),
      workIndices: pass.workIndices,
      gpuNanoseconds: nanoseconds,
    };
  });
  return ok({ passes: timed, totalGpuNanoseconds: total });
}

export async function replayTimedFrame(
  host: TimingHost,
  options: ReplayRunOptions,
  signal?: AbortSignal,
): Promise<Result<TimedReplay, RhiDebugError>> {
  if (host.replayTimedFrame !== undefined) {
    return host.replayTimedFrame(options, signal);
  }
  const { context } = host;
  const period = timestampPeriod(context);
  if (!period.ok) return period;
  const passes = closedPasses(host.index);
  const prepared = await host.reset();
  if (!prepared.ok) return prepared;
  const sets = createQuerySets(context, passes.length * 2, TIMING_ID);
  if (!sets.ok) return sets;
  const encoded = await encodeTimedFrame(host, options, sets.value, signal);
  if (!encoded.ok) return encoded;
  const ticks = await resolveTicks(context, sets.value, passes.length * 2);
  if (!ticks.ok) return ticks;
  const skipped = new Set(options.skip?.passIndices ?? []);
  return ok(timedReplay(ticks.value, passes, skipped, period.value));
}

export function timedReplay(
  ticks: BigUint64Array,
  passes: TapeIndex['passes'],
  skipped: ReadonlySet<number>,
  period: number,
): TimedReplay {
  const missing: MissingTimestamp[] = [];
  passes.forEach((pass, slot) => {
    if (skipped.has(pass.passIndex)) return;
    const begin = ticks[slot * 2] ?? 0n;
    const end = ticks[slot * 2 + 1] ?? 0n;
    if (begin === 0n && end === 0n) missing.push({ slot, reason: 'unwritten' });
    else if (begin === 0n || end === 0n) missing.push({ slot, reason: 'zero' });
    else if (end < begin) missing.push({ slot, reason: 'inverted' });
  });
  return { intervals: tickIntervals(ticks, passes, skipped, period), missing };
}

export function timestampPeriod(context: ReplayExecutionContext): Result<number, RhiDebugError> {
  const period = deviceTimestampPeriodNanoseconds(context.device);
  if (period === null) {
    return debugFailure('replay-capability-mismatch', {
      stage: 'replay',
      cause: 'per-pass timing needs a replay device with the timestamp-query feature',
    });
  }
  return ok(period);
}

export async function encodeTimedFrame(
  host: TimingHost,
  options: ReplayRunOptions,
  sets: readonly string[],
  signal?: AbortSignal,
): Promise<Result<void, RhiDebugError>> {
  const { context } = host;
  const plan = eventPlan(context, closedPasses(host.index), options);
  for (let eventIndex = 0; eventIndex < context.tape.events.length; eventIndex++) {
    const event = context.tape.events[eventIndex] as RhiCallEvent;
    if (signal?.aborted) return eventFailure(eventIndex, event, 'lookup', 'timing was aborted');
    if (isRetainedCreate(context, event, host.retained)) continue;
    const executed = await runEvent(context, plan, sets, event, eventIndex);
    if (!executed.ok) return executed;
  }
  return ok(undefined);
}

function eventPlan(
  context: ReplayExecutionContext,
  passes: TapeIndex['passes'],
  options: ReplayRunOptions,
): EventPlan {
  const skippedPasses = new Set(options.skip?.passIndices ?? []);
  const splitBefore = new Map<number, string>();
  const splitAfter = new Map<number, string>();
  for (const pass of passes) {
    if (!options.isolate || skippedPasses.has(pass.passIndex)) continue;
    const begin = context.tape.events[pass.beginEventIndex] as PassBegin;
    splitBefore.set(pass.beginEventIndex, begin.cmdHandleId);
    splitAfter.set(pass.endEventIndex as number, begin.cmdHandleId);
  }
  return {
    slotByBegin: new Map(passes.map((pass, slot) => [pass.beginEventIndex, slot])),
    skip: options.skip?.events ?? new Set(),
    isolation: options.isolate ? { segments: new Map() } : undefined,
    splitBefore,
    splitAfter,
  };
}

async function runEvent(
  context: ReplayExecutionContext,
  plan: EventPlan,
  sets: readonly string[],
  event: RhiCallEvent,
  eventIndex: number,
): Promise<Result<void, RhiDebugError>> {
  if (plan.skip.has(eventIndex)) return ok(undefined);
  const { isolation } = plan;
  if (isolation !== undefined) {
    if (isEncoderDebugEvent(event)) return ok(undefined);
    if (event.kind === 'submit') return submitIsolated(context, isolation, event, eventIndex);
    const before = plan.splitBefore.get(eventIndex);
    if (before !== undefined) {
      const split = splitEncoder(context, isolation, before, event, eventIndex);
      if (!split.ok) return split;
    }
  }
  const slot = plan.slotByBegin.get(eventIndex);
  const replayEvent =
    slot === undefined || (event.kind !== 'beginRenderPass' && event.kind !== 'beginComputePass')
      ? event
      : timedBegin(event, sets, slot);
  const executed = await executeEvent(context, replayEvent, eventIndex);
  if (!executed.ok) return executed;
  const after = plan.splitAfter.get(eventIndex);
  if (isolation === undefined || after === undefined) return ok(undefined);
  return splitEncoder(context, isolation, after, event, eventIndex);
}

export function tickIntervals(
  ticks: BigUint64Array,
  passes: TapeIndex['passes'],
  skipped: ReadonlySet<number>,
  period: number,
): (TimedInterval | null)[] {
  const raw = passes.map((pass, slot) => {
    const begin = ticks[slot * 2] ?? 0n;
    const end = ticks[slot * 2 + 1] ?? 0n;
    return skipped.has(pass.passIndex) || begin === 0n || end === 0n || end < begin
      ? null
      : { begin, end };
  });
  let origin: bigint | undefined;
  for (const interval of raw) {
    if (interval !== null && (origin === undefined || interval.begin < origin)) {
      origin = interval.begin;
    }
  }
  return raw.map((interval) =>
    interval === null || origin === undefined
      ? null
      : {
          begin: Number(interval.begin - origin) * period,
          end: Number(interval.end - origin) * period,
        },
  );
}

export function createQuerySets(
  context: ReplayExecutionContext,
  queryCount: number,
  prefix: string,
): Result<string[], RhiDebugError> {
  const sets: string[] = [];
  for (let first = 0; first < queryCount; first += QUERIES_PER_SET) {
    const count = Math.min(QUERIES_PER_SET, queryCount - first);
    let querySet: GPUQuerySet;
    try {
      querySet = context.device.createQuerySet({ type: 'timestamp', count });
    } catch (cause) {
      return timingFailure(`timestamp query set: ${String(cause)}`);
    }
    const id = `${prefix}:set:${sets.length}`;
    const registered = context.table.set(id, { kind: 'query-set', value: querySet });
    if (!registered.ok) return registered;
    sets.push(id);
  }
  return ok(sets);
}

function timedBegin(begin: PassBegin, sets: readonly string[], slot: number): PassBegin {
  const first = (slot * 2) % QUERIES_PER_SET;
  const timestampWrites = { beginningOfPassWriteIndex: first, endOfPassWriteIndex: first + 1 };
  const timestampQuerySetHandleId = sets[Math.floor((slot * 2) / QUERIES_PER_SET)] as string;
  return {
    ...begin,
    timestampQuerySetHandleId,
    desc: { ...begin.desc, timestampWrites },
  } as PassBegin;
}

export function resolveQuerySetsToBuffer(
  context: ReplayExecutionContext,
  sets: readonly string[],
  queryCount: number,
  destination: GPUBuffer,
  baseOffset = 0,
  label?: string,
): Result<void, RhiDebugError> {
  const { device, table } = context;
  try {
    const command = device.createCommandEncoder(label === undefined ? {} : { label });
    for (const [setIndex, id] of sets.entries()) {
      const first = setIndex * QUERIES_PER_SET;
      const count = Math.min(QUERIES_PER_SET, queryCount - first);
      const querySet = table.get(id)?.resource.value as GPUQuerySet;
      command.resolveQuerySet(querySet, 0, count, destination, baseOffset + first * 8);
    }
    device.queue.submit([command.finish()]);
    return ok(undefined);
  } catch (cause) {
    return timingFailure(`timestamp resolve: ${String(cause)}`);
  }
}

async function resolveTicks(
  context: ReplayExecutionContext,
  sets: readonly string[],
  queryCount: number,
): Promise<Result<BigUint64Array, RhiDebugError>> {
  const { device, table } = context;
  const size = Math.max(8, queryCount * 8);
  let buffer: GPUBuffer;
  try {
    buffer = device.createBuffer({ size, usage: QUERY_RESOLVE_COPY_SRC });
  } catch (cause) {
    return timingFailure(`timestamp resolve buffer: ${String(cause)}`);
  }
  const bufferId = `${TIMING_ID}:resolve`;
  const registered = table.set(bufferId, { kind: 'buffer', value: buffer }, { desc: { size } });
  if (!registered.ok) return registered;
  const resolved = resolveQuerySetsToBuffer(context, sets, queryCount, buffer);
  if (!resolved.ok) return resolved;
  const read = await readReplayResource(device, table, bufferId, undefined);
  if (!read.ok) return read;
  return ok(new BigUint64Array(read.value.bytes.slice(0, queryCount * 8).buffer));
}

export function timingFailure(cause: string): Result<never, RhiDebugError> {
  return debugFailure('readback-failed', { stage: 'readback', cause });
}
