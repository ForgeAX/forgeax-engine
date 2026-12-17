/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import type { RhiDebugError } from '../errors';
import {
  closedPasses,
  createQuerySets,
  encodeTimedFrame,
  QUERIES_PER_SET,
  type ReplayRunOptions,
  resolveQuerySetsToBuffer,
  type TimedReplay,
  type TimingHost,
  timedReplay,
  timestampPeriod,
  timingFailure,
} from './timing';

export const DEFAULT_PIPELINE_DEPTH = 4;

const QUERY_RESOLVE_COPY_SRC = 0x200 | 0x4;
const MAP_READ_COPY_DST = 0x1 | 0x8;
const MAP_MODE_READ = 0x1;
const RESOLVE_ALIGNMENT = 256;

interface Bank {
  readonly index: number;
  readonly resolve: GPUBuffer;
  readonly staging: GPUBuffer;
  jobs: number[];
  pending: Promise<undefined> | undefined;
}

interface Layout {
  readonly queries: number;
  readonly stride: number;
  readonly period: number;
}

export async function replayPipelined(
  host: TimingHost,
  jobs: readonly ReplayRunOptions[],
  depth = DEFAULT_PIPELINE_DEPTH,
  signal?: AbortSignal,
): Promise<Result<TimedReplay[], RhiDebugError>> {
  const period = timestampPeriod(host.context);
  if (!period.ok) return period;
  const queries = closedPasses(host.index).length * 2;
  const layout: Layout = {
    queries,
    stride: Math.ceil(Math.max(8, queries * 8) / RESOLVE_ALIGNMENT) * RESOLVE_ALIGNMENT,
    period: period.value,
  };
  const slots = Math.max(1, Math.min(depth, jobs.length));
  const banks: Bank[] = [];
  try {
    for (let b = 0; b < 2; b++) {
      const bank = createBank(host, layout, slots, b);
      if (!bank.ok) return bank;
      banks.push(bank.value);
    }
    const results: TimedReplay[] = [];
    for (let job = 0; job < jobs.length; job++) {
      const bank = banks[Math.floor(job / slots) % 2] as Bank;
      const slot = job % slots;
      if (slot === 0) {
        const drained = await drain(host, bank, layout, jobs, results);
        if (!drained.ok) return drained;
      }
      const ran = await runSlot(host, bank, layout, slot, jobs[job] as ReplayRunOptions, signal);
      if (!ran.ok) return ran;
      bank.jobs.push(job);
      if (slot === slots - 1 || job === jobs.length - 1) {
        const mapped = startReadback(host, bank, layout);
        if (!mapped.ok) return mapped;
      }
    }
    for (const bank of banks) {
      const drained = await drain(host, bank, layout, jobs, results);
      if (!drained.ok) return drained;
    }
    return ok(results);
  } finally {
    for (const bank of banks) {
      bank.resolve.destroy();
      bank.staging.destroy();
    }
  }
}

function createBank(
  host: TimingHost,
  layout: Layout,
  slots: number,
  bankIndex: number,
): Result<Bank, RhiDebugError> {
  const { device } = host.context;
  const size = layout.stride * slots;
  let resolve: GPUBuffer;
  try {
    resolve = device.createBuffer({ size, usage: QUERY_RESOLVE_COPY_SRC });
  } catch (cause) {
    return timingFailure(`timestamp bank: ${String(cause)}`);
  }
  let staging: GPUBuffer;
  try {
    staging = device.createBuffer({ size, usage: MAP_READ_COPY_DST });
  } catch (cause) {
    resolve.destroy();
    return timingFailure(`timestamp staging: ${String(cause)}`);
  }
  return ok({
    index: bankIndex,
    resolve,
    staging,
    jobs: [],
    pending: undefined,
  });
}

async function runSlot(
  host: TimingHost,
  bank: Bank,
  layout: Layout,
  slot: number,
  options: ReplayRunOptions,
  signal: AbortSignal | undefined,
): Promise<Result<void, RhiDebugError>> {
  const { context } = host;
  const reset = await host.reset();
  if (!reset.ok) return reset;
  const sets = freshQuerySets(host, layout, `replay:timing:bank${bank.index}:slot${slot}`);
  if (!sets.ok) return sets;
  const encoded = await encodeTimedFrame(host, options, sets.value, signal);
  if (!encoded.ok) return encoded;
  return resolveQuerySetsToBuffer(
    context,
    sets.value,
    layout.queries,
    bank.resolve,
    slot * layout.stride,
    'rhi-debug:timing-resolve',
  );
}

function freshQuerySets(
  host: TimingHost,
  layout: Layout,
  prefix: string,
): Result<string[], RhiDebugError> {
  const { context } = host;
  for (let set = 0; set * QUERIES_PER_SET < layout.queries; set++) {
    const previous = context.table.get(`${prefix}:set:${set}`)?.resource;
    if (previous?.kind === 'query-set') previous.value.destroy();
  }
  const created = createQuerySets(context, layout.queries, prefix);
  if (!created.ok) return created;
  for (const id of created.value) host.keep?.(id);
  return created;
}

function startReadback(host: TimingHost, bank: Bank, layout: Layout): Result<void, RhiDebugError> {
  const { device } = host.context;
  const size = bank.jobs.length * layout.stride;
  try {
    const encoder = device.createCommandEncoder({ label: 'rhi-debug:timing-readback' });
    encoder.copyBufferToBuffer(bank.resolve, 0, bank.staging, 0, size);
    device.queue.submit([encoder.finish()]);
    bank.pending = bank.staging.mapAsync(MAP_MODE_READ, 0, size);
    return ok(undefined);
  } catch (cause) {
    return timingFailure(`timestamp readback: ${String(cause)}`);
  }
}

async function drain(
  host: TimingHost,
  bank: Bank,
  layout: Layout,
  jobs: readonly ReplayRunOptions[],
  results: TimedReplay[],
): Promise<Result<void, RhiDebugError>> {
  if (bank.pending === undefined) return ok(undefined);
  const pending = bank.pending;
  bank.pending = undefined;
  try {
    await pending;
  } catch (cause) {
    return timingFailure(`timestamp map: ${String(cause)}`);
  }
  try {
    const range = bank.staging.getMappedRange(0, bank.jobs.length * layout.stride);
    const passes = closedPasses(host.index);
    for (const [slot, job] of bank.jobs.entries()) {
      const start = slot * layout.stride;
      const ticks = new BigUint64Array(range.slice(start, start + layout.queries * 8));
      const skipped = new Set(jobs[job]?.skip?.passIndices ?? []);
      results[job] = timedReplay(ticks, passes, skipped, layout.period);
    }
  } catch (cause) {
    return timingFailure(`timestamp mapped range: ${String(cause)}`);
  } finally {
    try {
      bank.staging.unmap();
    } catch {
      // Ignore unmap errors on lost/destroyed buffers.
    }
  }
  bank.jobs = [];
  return ok(undefined);
}
