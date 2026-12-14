// @forgeax/engine-rhi-debug/src/replay/execute-support -- replay event helpers.

/// <reference types="@webgpu/types" />

import { err, ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import type { InitialDataSlice, RhiCallEvent, Tape, TapeBlob } from '../protocol/types';
import {
  RAY_QUERY_WGSL_ENABLE,
  type RecordableGPUCommandEncoder,
  webgpuRayQueryCaps,
  wgslEnablesRayQuery,
} from '../ray-query';
import type { ReplayExecutionContext } from './execute';
import type { ReplayResourceValues } from './resources';

export type ReplayShaderCompilerError =
  | Error
  | string
  | { readonly code?: string; readonly hint?: string; readonly message?: string };

export type ReplayShaderCompiler = (
  device: GPUDevice,
  desc: { readonly code: string; readonly label?: string | undefined },
) => Promise<Result<GPUShaderModule, ReplayShaderCompilerError>>;

export async function compileReplayShaderModule(
  device: GPUDevice,
  desc: { readonly code: string; readonly label?: string | undefined },
): Promise<Result<GPUShaderModule, ReplayShaderCompilerError>> {
  if (wgslEnablesRayQuery(desc.code)) {
    const rayCaps = webgpuRayQueryCaps(device);
    if (!rayCaps.supported) {
      return err(
        new Error(
          `shader module with '${RAY_QUERY_WGSL_ENABLE}' requires hardware Ray Query (${rayCaps.reason})`,
        ),
      );
    }
  }
  let module: GPUShaderModule;
  try {
    module = device.createShaderModule(
      desc.label === undefined ? { code: desc.code } : { code: desc.code, label: desc.label },
    );
  } catch (cause) {
    return err(cause instanceof Error ? cause : new Error(String(cause)));
  }
  if (typeof module.getCompilationInfo !== 'function') return ok(module);
  let info: GPUCompilationInfo;
  try {
    info = await module.getCompilationInfo();
  } catch {
    return ok(module);
  }
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    return err(new Error(errors.map((m) => m.message).join('; ')));
  }
  return ok(module);
}

/** Decoded tape events are immutable replay input, so entries borrow them uncopied. */
export function eventRecord(event: RhiCallEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

function formatCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  if (cause !== null && typeof cause === 'object') {
    const record = cause as {
      code?: unknown;
      hint?: unknown;
      message?: unknown;
      detail?: { cause?: unknown } | undefined;
    };
    if (typeof record.detail?.cause === 'string' && record.detail.cause.length > 0) {
      return record.detail.cause;
    }
    if (typeof record.message === 'string' && record.message.length > 0) return record.message;
    if (typeof record.code === 'string' && typeof record.hint === 'string') {
      return `${record.code}: ${record.hint}`;
    }
    if (typeof record.hint === 'string') return record.hint;
    if (typeof record.code === 'string') return record.code;
  }
  return String(cause);
}

export function eventFailure(
  eventIndex: number,
  event: RhiCallEvent,
  stage: 'lookup' | 'create' | 'write' | 'encode' | 'finish' | 'submit',
  cause: unknown,
): Result<never, RhiDebugError> {
  return debugFailure('replay-event-failed', {
    eventIndex,
    kind: event.kind,
    stage,
    cause: formatCause(cause),
  });
}

const blobIndexes = new WeakMap<Tape, ReadonlyMap<string, TapeBlob>>();

/** Hash lookup derived once per decoded tape; replays resolve thousands of blobs. */
export function tapeBlob(tape: Tape, hash: string): TapeBlob | undefined {
  let index = blobIndexes.get(tape);
  if (index === undefined) {
    index = new Map(tape.blobs.map((candidate) => [candidate.hash, candidate]));
    blobIndexes.set(tape, index);
  }
  return index.get(hash);
}

export function blob(
  tape: Tape,
  hash: string,
  event: RhiCallEvent,
  eventIndex: number,
): Result<Uint8Array, RhiDebugError> {
  const found = tapeBlob(tape, hash);
  return found === undefined
    ? eventFailure(eventIndex, event, 'lookup', `blob ${hash} is missing`)
    : ok(found.bytes);
}

export function bootstrapBlob(
  tape: Tape,
  slice: InitialDataSlice,
  event: RhiCallEvent,
  eventIndex: number,
): Result<Uint8Array, RhiDebugError> {
  const bytes = blob(tape, slice.hash, event, eventIndex);
  if (!bytes.ok) return bytes;
  const end = slice.byteOffset + slice.byteLength;
  if (
    !Number.isSafeInteger(slice.byteOffset) ||
    !Number.isSafeInteger(slice.byteLength) ||
    slice.byteOffset < 0 ||
    slice.byteLength < 0 ||
    end > bytes.value.byteLength
  ) {
    return eventFailure(
      eventIndex,
      event,
      'lookup',
      `blob ${slice.hash} does not contain initialData slice [${slice.byteOffset}, ${end})`,
    );
  }
  return ok(bytes.value.subarray(slice.byteOffset, end));
}

export function clearBuffer(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'clearBuffer' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  const buffer = context.table.require(event.handleId, 'buffer', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  if (!buffer.ok) return buffer;
  try {
    encoder.value.clearBuffer(buffer.value, event.offset, event.size);
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
}

export function commandEncoderCall(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'pushDebugGroup' | 'popDebugGroup' | 'insertDebugMarker' }>,
  eventIndex: number,
  call: (encoder: RecordableGPUCommandEncoder) => void,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  call(encoder.value);
  return ok(undefined);
}

export function finish(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'finish' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  let commandBuffer: GPUCommandBuffer;
  try {
    commandBuffer = encoder.value.finish();
  } catch (cause) {
    return eventFailure(eventIndex, event, 'finish', cause);
  }
  return context.table.set(
    event.cmdHandleId,
    { kind: 'command-buffer', value: commandBuffer },
    eventRecord(event),
  );
}

export function endPass(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'endRenderPass' | 'endComputePass' }>,
  eventIndex: number,
  kind: 'render-pass' | 'compute-pass',
): Result<void, RhiDebugError> {
  const pass = context.table.require(event.passHandleId, kind, eventIndex, event.kind);
  if (!pass.ok) return pass;
  pass.value.end();
  context.table.delete(event.passHandleId);
  return ok(undefined);
}

export function seedInitialData(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'initialData' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const entry = context.table.get(event.handleId);
  const bytes = blob(context.tape, event.dataHash, event, eventIndex);
  if (!bytes.ok) return bytes;
  if (entry?.resource.kind === 'buffer') {
    try {
      context.queue.writeBuffer(entry.resource.value, 0, bytes.value as Uint8Array<ArrayBuffer>);
      return ok(undefined);
    } catch (cause) {
      return eventFailure(eventIndex, event, 'write', cause);
    }
  }
  return eventFailure(
    eventIndex,
    event,
    'lookup',
    'initialData currently requires a buffer resource',
  );
}

export function passCall<K extends 'render-pass' | 'compute-pass' | 'pass'>(
  context: ReplayExecutionContext,
  event: RhiCallEvent,
  eventIndex: number,
  kind: K,
  call: (
    pass: ReplayResourceValues[K extends 'pass' ? 'render-pass' | 'compute-pass' : K],
  ) => Result<void, RhiDebugError>,
): Result<void, RhiDebugError> {
  const passId = 'passHandleId' in event ? event.passHandleId : undefined;
  if (passId === undefined) {
    return eventFailure(eventIndex, event, 'lookup', 'pass handle is missing');
  }
  const resource = context.table.get(passId)?.resource;
  if (
    resource === undefined ||
    (resource.kind !== 'render-pass' && resource.kind !== 'compute-pass') ||
    (kind !== 'pass' && resource.kind !== kind)
  ) {
    return missingResource(eventIndex, event, passId, kind);
  }
  return call(
    resource.value as ReplayResourceValues[K extends 'pass' ? 'render-pass' | 'compute-pass' : K],
  );
}

export function voidPassCall<K extends 'render-pass' | 'compute-pass' | 'pass'>(
  context: ReplayExecutionContext,
  event: RhiCallEvent,
  eventIndex: number,
  kind: K,
  call: (pass: ReplayResourceValues[K extends 'pass' ? 'render-pass' | 'compute-pass' : K]) => void,
): Result<void, RhiDebugError> {
  return passCall(context, event, eventIndex, kind, (pass) => {
    call(pass);
    return ok(undefined);
  });
}

export function missingResource(
  eventIndex: number,
  event: RhiCallEvent,
  resourceId: string,
  expected: string,
): Result<never, RhiDebugError> {
  return eventFailure(eventIndex, event, 'lookup', `resource ${resourceId} is not a ${expected}`);
}

export function unsupportedEvent(
  eventIndex: number,
  event: RhiCallEvent,
  cause: string,
): Result<never, RhiDebugError> {
  return eventFailure(eventIndex, event, 'lookup', cause);
}
