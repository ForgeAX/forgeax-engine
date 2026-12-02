import type { CommandBuffer, RhiCommandEncoder, RhiRenderPassEncoder } from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { RhiDebugError } from '../errors';
import type { TapeIndex, TapeWorkEntry } from '../protocol/tape-index';
import type { RhiCallEvent } from '../protocol/types';
import { eventFailure, executeEvent, type ReplayExecutionContext } from './execute';

export async function replayThroughWork(
  context: ReplayExecutionContext,
  index: TapeIndex,
  work: TapeWorkEntry,
  retained: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Result<void, RhiDebugError>> {
  for (let eventIndex = 0; eventIndex <= work.eventIndex; eventIndex++) {
    const event = context.tape.events[eventIndex];
    if (event === undefined) break;
    if (signal?.aborted) {
      return eventFailure(eventIndex, event, 'lookup', 'inspectWork was aborted');
    }
    if (isRetainedCreate(context, event, retained)) continue;
    const result = await executeEvent(context, event, eventIndex);
    if (!result.ok) return result;
  }
  return finalizeWorkPass(context, index, work);
}

/** An immutable object kept from an earlier replay generation needs no re-creation. */
export function isRetainedCreate(
  context: ReplayExecutionContext,
  event: RhiCallEvent,
  retained: ReadonlySet<string>,
): boolean {
  if (!event.kind.startsWith('create') && event.kind !== 'getBindGroupLayout') return false;
  const handleId = (event as { readonly handleId?: unknown }).handleId;
  return (
    typeof handleId === 'string' &&
    retained.has(handleId) &&
    context.table.get(handleId) !== undefined
  );
}

async function finalizeWorkPass(
  context: ReplayExecutionContext,
  index: TapeIndex,
  work: TapeWorkEntry,
): Promise<Result<void, RhiDebugError>> {
  const pass = index.passes.find((candidate) => candidate.passIndex === work.passIndex);
  if (pass === undefined) return ok(undefined);
  const begin = context.tape.events[pass.beginEventIndex];
  if (begin?.kind !== 'beginRenderPass' && begin?.kind !== 'beginComputePass') return ok(undefined);
  const entry = context.table.get(begin.passHandleId);
  if (entry?.resource.kind !== 'render-pass' && entry?.resource.kind !== 'compute-pass') {
    return eventFailure(
      pass.beginEventIndex,
      begin,
      'lookup',
      `pass ${begin.passHandleId} is not open`,
    );
  }
  const closed = closeReplayPass(context, entry, begin, pass, work.eventIndex);
  if (!closed.ok) return closed;
  const finishEventIndex = findNextEvent(
    context.tape.events,
    pass.beginEventIndex,
    'finish',
    begin.cmdHandleId,
  );
  const encoder = context.table.get(begin.cmdHandleId);
  if (encoder?.resource.kind !== 'command') {
    return eventFailure(
      finishEventIndex ?? work.eventIndex,
      begin,
      'lookup',
      `encoder ${begin.cmdHandleId} is not available`,
    );
  }
  const closure = await replayCommandClosure(
    context,
    begin.cmdHandleId,
    (pass.endEventIndex ?? work.eventIndex) + 1,
    finishEventIndex ?? context.tape.events.length,
  );
  if (!closure.ok) return closure;
  const groupsClosed = closeReplayDebugGroups(
    context,
    begin.cmdHandleId,
    work.eventIndex,
    encoder.resource.value,
  );
  if (!groupsClosed.ok) return groupsClosed;
  const finished = encoder.resource.value.finish();
  const finishEvent = context.tape.events[finishEventIndex ?? work.eventIndex] ?? begin;
  if (!finished.ok)
    return eventFailure(finishEventIndex ?? work.eventIndex, finishEvent, 'finish', finished.error);
  context.table.set(begin.cmdHandleId, {
    kind: 'command-buffer',
    value: finished.value,
  });
  const submitEventIndex = findNextEvent(
    context.tape.events,
    finishEventIndex ?? pass.beginEventIndex,
    'submit',
    begin.cmdHandleId,
  );
  const uploads = await replayPendingUploads(
    context,
    work.eventIndex + 1,
    submitEventIndex ?? work.eventIndex + 1,
  );
  if (!uploads.ok) return uploads;
  const preceding = await finishPrecedingSubmission(
    context,
    begin.cmdHandleId,
    work.eventIndex,
    submitEventIndex,
  );
  if (!preceding.ok) return preceding;
  const submitted = context.queue.submit([...preceding.value, finished.value]);
  const submitEvent = context.tape.events[submitEventIndex ?? work.eventIndex] ?? begin;
  if (!submitted.ok)
    return eventFailure(
      submitEventIndex ?? work.eventIndex,
      submitEvent,
      'submit',
      submitted.error,
    );
  await context.queue.onSubmittedWorkDone();
  return ok(undefined);
}

/**
 * Command buffers listed before the selected encoder in its submit execute
 * first on the GPU, even when they were recorded later (for example a mip
 * generation encoder). Record their remaining commands and return them in
 * submission order so the selected prefix observes the same GPU state.
 */
async function finishPrecedingSubmission(
  context: ReplayExecutionContext,
  cmdHandleId: string,
  selectedEventIndex: number,
  submitEventIndex: number | undefined,
): Promise<Result<CommandBuffer[], RhiDebugError>> {
  const submit = submitEventIndex === undefined ? undefined : context.tape.events[submitEventIndex];
  if (submit?.kind !== 'submit') return ok([]);
  const position = submit.cmdHandleIds.indexOf(cmdHandleId);
  if (position <= 0) return ok([]);
  const encoders = new Set(submit.cmdHandleIds.slice(0, position));
  const passes = new Set<string>();
  for (let index = 0; index < (submitEventIndex as number); index++) {
    const event = context.tape.events[index];
    if (
      (event?.kind === 'beginRenderPass' || event?.kind === 'beginComputePass') &&
      encoders.has(event.cmdHandleId)
    )
      passes.add(event.passHandleId);
  }
  for (let index = selectedEventIndex + 1; index < (submitEventIndex as number); index++) {
    const event = context.tape.events[index];
    if (event === undefined) continue;
    // Objects those commands reference may be created after the selected work.
    const handleId = (event as { readonly handleId?: unknown }).handleId;
    const creates =
      (event.kind.startsWith('create') || event.kind === 'getBindGroupLayout') &&
      event.kind !== 'createCommandEncoder' &&
      typeof handleId === 'string' &&
      context.table.get(handleId) === undefined;
    const owner =
      'cmdHandleId' in event
        ? encoders.has(event.cmdHandleId)
        : 'passHandleId' in event && passes.has(event.passHandleId);
    if (!owner && !creates) continue;
    const result = await executeEvent(context, event, index);
    if (!result.ok) return result;
  }
  const buffers: CommandBuffer[] = [];
  for (const id of submit.cmdHandleIds.slice(0, position)) {
    const buffer = context.table.require(
      id,
      'command-buffer',
      submitEventIndex as number,
      'submit',
    );
    if (!buffer.ok) return buffer;
    buffers.push(buffer.value);
  }
  return ok(buffers);
}

export function closeReplayPass(
  context: ReplayExecutionContext,
  entry: NonNullable<ReturnType<ReplayExecutionContext['table']['get']>>,
  begin: Extract<RhiCallEvent, { kind: 'beginRenderPass' | 'beginComputePass' }>,
  pass: TapeIndex['passes'][number],
  selectedEventIndex: number,
): Result<void, RhiDebugError> {
  if (entry.resource.kind !== 'render-pass' && entry.resource.kind !== 'compute-pass')
    return eventFailure(selectedEventIndex, begin, 'lookup', 'resource is not an open pass');
  const activeQuery = activeOcclusionQuery(
    context.tape.events,
    begin.kind === 'beginRenderPass' ? begin.passHandleId : undefined,
    pass.beginEventIndex,
    selectedEventIndex,
  );
  if (!activeQuery.ok) return activeQuery;
  try {
    if (activeQuery.value !== undefined) {
      if (entry.resource.kind !== 'render-pass') {
        return eventFailure(
          activeQuery.value.eventIndex,
          activeQuery.value.event,
          'lookup',
          'an active occlusion query belongs to a non-render pass',
        );
      }
      const endedQuery = entry.resource.value.endOcclusionQuery();
      if (!endedQuery.ok) {
        return eventFailure(
          activeQuery.value.eventIndex,
          activeQuery.value.event,
          'encode',
          endedQuery.error,
        );
      }
    }
    if (entry.resource.kind === 'render-pass') {
      const groupsClosed = closeReplayDebugGroups(
        context,
        begin.passHandleId,
        selectedEventIndex,
        entry.resource.value,
      );
      if (!groupsClosed.ok) return groupsClosed;
    }
    entry.resource.value.end();
  } catch (cause) {
    return eventFailure(pass.endEventIndex ?? selectedEventIndex, begin, 'encode', cause);
  }
  context.table.delete(begin.passHandleId);
  return ok(undefined);
}

// Inspection stops at the selected work, before the recorded scope exits.
// Derive only the still-open scopes from that prefix; never execute later work.
export function closeReplayDebugGroups(
  context: ReplayExecutionContext,
  handleId: string,
  throughEventIndex: number,
  encoder: RhiCommandEncoder | RhiRenderPassEncoder,
): Result<void, RhiDebugError> {
  const open = openDebugGroups(context, handleId, throughEventIndex);
  for (let index = open.length - 1; index >= 0; index--) {
    const scope = open[index];
    if (scope === undefined) continue;
    try {
      encoder.popDebugGroup();
    } catch (cause) {
      return eventFailure(scope.eventIndex, scope.event, 'encode', cause);
    }
  }
  return ok(undefined);
}

interface OpenDebugGroup {
  readonly event: Extract<RhiCallEvent, { kind: 'pushDebugGroup' | 'passPushDebugGroup' }>;
  readonly eventIndex: number;
}

/** Debug scopes of one encoder or pass still open after `throughEventIndex`, outermost first. */
export function openDebugGroups(
  context: ReplayExecutionContext,
  handleId: string,
  throughEventIndex: number,
): OpenDebugGroup[] {
  const open: OpenDebugGroup[] = [];
  for (let eventIndex = 0; eventIndex <= throughEventIndex; eventIndex++) {
    const event = context.tape.events[eventIndex];
    if (event === undefined) continue;
    if (
      (event.kind === 'pushDebugGroup' && event.cmdHandleId === handleId) ||
      (event.kind === 'passPushDebugGroup' && event.passHandleId === handleId)
    ) {
      open.push({ event, eventIndex });
    } else if (
      (event.kind === 'popDebugGroup' && event.cmdHandleId === handleId) ||
      (event.kind === 'passPopDebugGroup' && event.passHandleId === handleId)
    ) {
      open.pop();
    }
  }
  return open;
}

async function replayCommandClosure(
  context: ReplayExecutionContext,
  cmdHandleId: string,
  start: number,
  end: number,
): Promise<Result<void, RhiDebugError>> {
  for (let eventIndex = start; eventIndex < end; eventIndex++) {
    const event = context.tape.events[eventIndex];
    if (event === undefined || !isCommandClosureEvent(event)) continue;
    if (event.cmdHandleId !== cmdHandleId) continue;
    const result = await executeEvent(context, event, eventIndex);
    if (!result.ok) return result;
  }
  return ok(undefined);
}

type ActiveOcclusionQuery = Extract<RhiCallEvent, { kind: 'beginOcclusionQuery' }>;

export function activeOcclusionQuery(
  events: readonly RhiCallEvent[],
  passHandleId: string | undefined,
  beginEventIndex: number,
  selectedEventIndex: number,
): Result<
  { readonly eventIndex: number; readonly event: ActiveOcclusionQuery } | undefined,
  RhiDebugError
> {
  if (passHandleId === undefined) return ok(undefined);
  let active: { readonly eventIndex: number; readonly event: ActiveOcclusionQuery } | undefined;
  for (let eventIndex = beginEventIndex + 1; eventIndex <= selectedEventIndex; eventIndex++) {
    const event = events[eventIndex];
    if (event === undefined || !('passHandleId' in event) || event.passHandleId !== passHandleId)
      continue;
    if (event.kind === 'beginOcclusionQuery') {
      if (active !== undefined) {
        return eventFailure(
          eventIndex,
          event,
          'encode',
          'an occlusion query is already active for this render pass',
        );
      }
      active = { eventIndex, event };
    } else if (event.kind === 'endOcclusionQuery') {
      if (active === undefined) {
        return eventFailure(
          eventIndex,
          event,
          'encode',
          'an occlusion query ended without a matching begin',
        );
      }
      active = undefined;
    }
  }
  return ok(active);
}

const COMMAND_CLOSURE_KINDS = new Set<RhiCallEvent['kind']>([
  'resolveQuerySet',
  'copyBufferToBuffer',
  'copyBufferToTexture',
  'copyTextureToBuffer',
  'copyTextureToTexture',
  'clearBuffer',
]);

export function isCommandClosureEvent(event: RhiCallEvent): event is Extract<
  RhiCallEvent,
  {
    kind:
      | 'resolveQuerySet'
      | 'copyBufferToBuffer'
      | 'copyBufferToTexture'
      | 'copyTextureToBuffer'
      | 'copyTextureToTexture'
      | 'clearBuffer';
  }
> {
  return COMMAND_CLOSURE_KINDS.has(event.kind);
}

export async function replayPendingUploads(
  context: ReplayExecutionContext,
  start: number,
  end: number,
  executed?: Set<number>,
): Promise<Result<void, RhiDebugError>> {
  // Queue uploads are ordered against submission, not command recording.
  for (let index = start; index < end; index++) {
    const event = context.tape.events[index];
    if (event?.kind !== 'writeBuffer' && event?.kind !== 'writeTexture') continue;
    if (executed?.has(index)) continue;
    const target =
      event.kind === 'writeBuffer' ? event.handleId : event.destination.textureHandleId;
    if (context.table.get(target) === undefined) continue;
    const uploaded = await executeEvent(context, event, index);
    if (!uploaded.ok) return uploaded;
    executed?.add(index);
  }
  return ok(undefined);
}

export function findNextEvent(
  events: readonly RhiCallEvent[],
  start: number,
  kind: 'finish' | 'submit',
  commandId: string,
): number | undefined {
  for (let index = start + 1; index < events.length; index++) {
    const event = events[index];
    if (event?.kind === 'finish' && kind === 'finish' && event.cmdHandleId === commandId)
      return index;
    if (event?.kind === 'submit' && kind === 'submit' && event.cmdHandleIds.includes(commandId))
      return index;
  }
  return undefined;
}
