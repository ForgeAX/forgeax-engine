import { type Buffer, err, ok, type Result, type RhiDevice, RhiError } from '@forgeax/engine-rhi';
import {
  DEPTH_MIN_PARAMS_BYTE_SIZE,
  entryHasDepthRead,
  type PostProcessShaderEntry,
  postProcessShaderEntrySignature,
  postProcessShaderModuleLabel,
} from '../fullscreen-post-process-pass';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import { PostProcessError } from '../post-process-errors';
import type { RenderSystemInternals } from '../record/render-context';
import type { RecoveryPostProcessResources } from '../recovery/types';
import { getOrInit } from './bgl-helpers';
import {
  isDeferredPostProcessEntry,
  preparedPostProcessSource,
} from './deferred-post-process-entry';

interface PostProcessParamsCandidate {
  readonly buffers: Map<string, Buffer>;
  readonly created: Buffer[];
}

function paramsByteSize(id: string, entry: PostProcessShaderEntry): number {
  if (id === 'forgeax.taa-resolve') return 0;
  return entry.params?.byteSize ?? (entryHasDepthRead(entry) ? DEPTH_MIN_PARAMS_BYTE_SIZE : 0);
}

/** A successful return transfers ownership of the initialized buffer to its caller. */
function createParamsBuffer(
  device: RhiDevice,
  id: string,
  entry: PostProcessShaderEntry,
  size: number,
): Buffer {
  const created = device.createBuffer({
    label: `post-process-params-${id}`,
    size,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    mappedAtCreation: false,
  });
  if (!created.ok) throw created.error;
  try {
    if (entry.params) {
      const written = device.queue.writeBuffer(created.value, 0, entry.params.defaultValue);
      if (!written.ok) throw written.error;
    }
    return created.value;
  } catch (cause) {
    device.destroyBuffer(created.value);
    throw cause;
  }
}

/** Own post-process declarations and their device-bound parameter buffer lifecycle. */
export function createPostProcessParamsOwner(
  internals: Pick<RenderSystemInternals, 'device' | 'errorRegistry'>,
  invalidate: (id: string, moduleLabel: string | undefined) => void,
  afterSubmission?: (device: RhiDevice, release: () => void) => void,
) {
  let postProcessParamsBuffers = new Map<string, Buffer>();
  let postProcessParamsDevice = internals.device;
  const builtinPostProcessEntries = new Map<string, PostProcessShaderEntry>();
  let activeFeaturePostProcessEntries: ReadonlyMap<string, PostProcessShaderEntry> = new Map();
  const lookupPostProcess = (id: string): PostProcessShaderEntry | undefined =>
    builtinPostProcessEntries.get(id) ?? activeFeaturePostProcessEntries.get(id);
  const writtenIn = new WeakMap<Buffer, number>();
  const repeated = new Map<Buffer, { slots: Buffer[]; used: number }>();
  let sequence = 0;
  let recording = false;
  const getPostProcessParamsBuffer = (id: string, access?: 'write'): Buffer | undefined => {
    const base = postProcessParamsBuffers.get(id);
    if (base === undefined || access !== 'write' || !recording) return base;
    if (writtenIn.get(base) !== sequence) {
      writtenIn.set(base, sequence);
      return base;
    }
    const row = getOrInit(repeated, base, () => ({ slots: [], used: 0 }));
    let buffer = row.slots[row.used];
    if (buffer === undefined) {
      const params = lookupPostProcess(id)?.params;
      if (params === undefined) return base;
      buffer = postProcessParamsDevice
        .createBuffer({
          label: `post-process-params-${id}-draw-${row.used + 2}`,
          size: params.byteSize,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        })
        .unwrap();
      row.slots.push(buffer);
    }
    row.used++;
    return buffer;
  };
  const finishRecording = (): void => {
    if (!recording) return;
    recording = false;
    if (repeated.size === 0) return;
    for (const [base, row] of repeated) {
      if (row.used < row.slots.length) retirePostProcessParams(row.slots.splice(row.used));
      if (row.used === 0) repeated.delete(base);
      row.used = 0;
    }
  };
  const releaseRepeated = (): void => {
    for (const row of repeated.values()) retirePostProcessParams(row.slots);
    repeated.clear();
    recording = false;
  };
  function* declarations(features: ReadonlyMap<string, PostProcessShaderEntry>) {
    for (const builtin of builtinPostProcessEntries) {
      const override = features.get(builtin[0]);
      yield override === undefined ? builtin : ([builtin[0], override] as const);
    }
    for (const feature of features) {
      if (!builtinPostProcessEntries.has(feature[0])) yield feature;
    }
  }
  const disposePostProcessResources = (resources: RecoveryPostProcessResources): void =>
    destroyPostProcessParams(resources.paramsBuffers.values(), resources.device);
  const prepareRecoveryPostProcessResources = (
    device: RhiDevice,
  ): Result<RecoveryPostProcessResources, RhiError> => {
    const paramsBuffers = new Map<string, Buffer>();
    try {
      for (const [id, entry] of declarations(activeFeaturePostProcessEntries)) {
        const size = paramsByteSize(id, entry);
        if (size) paramsBuffers.set(id, createParamsBuffer(device, id, entry, size));
      }
    } catch (cause) {
      disposePostProcessResources({ device, paramsBuffers });
      if (cause instanceof RhiError) return err(cause);
      return err(
        RhiError.runtimeFailure(
          'post-process recovery resources are created on the candidate device',
          cause instanceof Error ? cause.message : String(cause),
        ),
      );
    }
    return ok({ device, paramsBuffers });
  };
  const publishRecoveryPostProcessResources = (candidate: RecoveryPostProcessResources): void => {
    if (candidate.paramsBuffers === postProcessParamsBuffers) return;
    releaseRepeated();
    const previous = { device: postProcessParamsDevice, paramsBuffers: postProcessParamsBuffers };
    postProcessParamsDevice = candidate.device;
    postProcessParamsBuffers = candidate.paramsBuffers;
    disposePostProcessResources(previous);
  };
  const discardRecoveryPostProcessResources = (candidate: RecoveryPostProcessResources): void => {
    if (candidate.paramsBuffers === postProcessParamsBuffers) {
      releaseRepeated();
      postProcessParamsBuffers = new Map();
    }
    disposePostProcessResources(candidate);
  };
  const destroyPostProcessParams = (
    buffers: Iterable<Buffer>,
    device = postProcessParamsDevice,
  ): void => {
    for (const buffer of buffers) {
      const destroyed = device.destroyBuffer(buffer);
      if (!destroyed.ok) internals.errorRegistry.fire(destroyed.error);
    }
  };
  const disposeActivePostProcessResources = (): void => {
    releaseRepeated();
    const resources = { device: postProcessParamsDevice, paramsBuffers: postProcessParamsBuffers };
    postProcessParamsBuffers = new Map();
    disposePostProcessResources(resources);
  };
  const matchingBuffer = (id: string, entry: PostProcessShaderEntry): Buffer | undefined => {
    const buffer = postProcessParamsBuffers.get(id);
    if (!buffer) return undefined;
    const accepted = lookupPostProcess(id);
    if (
      accepted &&
      ((accepted === entry && isDeferredPostProcessEntry(entry)) ||
        postProcessShaderEntrySignature(accepted) === postProcessShaderEntrySignature(entry))
    )
      return buffer;
    return undefined;
  };
  const retainsParamsBuffer = (id: string, entry: PostProcessShaderEntry): boolean | 0 =>
    paramsByteSize(id, entry) === 0 ? 0 : matchingBuffer(id, entry) !== undefined;
  /**
   * Allocation-free steady-state check run before every frame's preparation:
   * every declaration keeps its active buffer and no active buffer is
   * orphaned, so the active map itself is the candidate.
   */
  const paramsBuffersUnchanged = (
    featureEntries: ReadonlyMap<string, PostProcessShaderEntry>,
  ): boolean => {
    let retained = 0;
    for (const id of builtinPostProcessEntries.keys()) {
      // An admitted feature declaration takes precedence for parameter allocation.
      const entry = (featureEntries.get(id) ??
        builtinPostProcessEntries.get(id)) as PostProcessShaderEntry;
      const kept = retainsParamsBuffer(id, entry);
      if (kept === false) return false;
      if (kept) retained++;
    }
    for (const id of featureEntries.keys()) {
      if (builtinPostProcessEntries.has(id)) continue;
      const kept = retainsParamsBuffer(id, featureEntries.get(id) as PostProcessShaderEntry);
      if (kept === false) return false;
      if (kept) retained++;
    }
    return retained === postProcessParamsBuffers.size;
  };
  const preparePostProcessParamsResources = (
    featureEntries: ReadonlyMap<string, PostProcessShaderEntry>,
  ): Result<PostProcessParamsCandidate, RhiError> => {
    if (paramsBuffersUnchanged(featureEntries))
      return ok({ buffers: postProcessParamsBuffers, created: [] });
    const next = new Map<string, Buffer>();
    const allocated: Buffer[] = [];
    try {
      for (const [id, entry] of declarations(featureEntries)) {
        const size = paramsByteSize(id, entry);
        if (!size) continue;
        const existing = matchingBuffer(id, entry);
        if (existing !== undefined) {
          next.set(id, existing);
        } else {
          const buffer = createParamsBuffer(internals.device, id, entry, size);
          allocated.push(buffer);
          next.set(id, buffer);
        }
      }
    } catch (cause) {
      destroyPostProcessParams(allocated, internals.device);
      if (cause instanceof RhiError) return err(cause);
      throw cause;
    }
    return ok({ buffers: next, created: allocated });
  };
  const discardPostProcessParamsCandidate = (candidate: PostProcessParamsCandidate): void => {
    destroyPostProcessParams(candidate.created);
    candidate.created.length = 0;
  };
  const retirePostProcessParams = (buffers: readonly Buffer[]): void => {
    if (buffers.length === 0) return;
    const device = postProcessParamsDevice;
    const release = (): void => destroyPostProcessParams(buffers, device);
    if (afterSubmission !== undefined) {
      afterSubmission(device, release);
      return;
    }
    try {
      void device.queue.onSubmittedWorkDone().then(release, release);
    } catch {
      release();
    }
  };
  const acceptPostProcessParamsCandidate = (candidate: PostProcessParamsCandidate): void => {
    if (candidate.buffers === postProcessParamsBuffers) return;
    let retired: Buffer[] | undefined;
    let retained: Set<Buffer> | undefined;
    postProcessParamsBuffers.forEach((buffer, id) => {
      if (candidate.buffers.get(id) === buffer) return;
      retained ??= new Set(candidate.buffers.values());
      if (!retained.has(buffer)) {
        retired ??= [];
        retired.push(buffer);
      }
    });
    postProcessParamsBuffers = candidate.buffers;
    // Admission transfers disposal ownership to the active map. A later
    // frame abort cannot destroy an admitted or already retired allocation.
    candidate.created.length = 0;
    if (retired !== undefined) retirePostProcessParams(retired);
  };
  return {
    get builtinEntries(): ReadonlyMap<string, PostProcessShaderEntry> {
      return builtinPostProcessEntries;
    },
    get featureEntries(): ReadonlyMap<string, PostProcessShaderEntry> {
      return activeFeaturePostProcessEntries;
    },
    set featureEntries(entries: ReadonlyMap<string, PostProcessShaderEntry>) {
      activeFeaturePostProcessEntries = entries;
    },
    lookup: lookupPostProcess,
    getBuffer: getPostProcessParamsBuffer,
    beginRecording(): void {
      finishRecording();
      recording = true;
      sequence++;
    },
    finishRecording,
    prepare: preparePostProcessParamsResources,
    accept: acceptPostProcessParamsCandidate,
    discard: discardPostProcessParamsCandidate,
    dispose: disposeActivePostProcessResources,
    prepareRecovery: prepareRecoveryPostProcessResources,
    publishRecovery: publishRecoveryPostProcessResources,
    discardRecovery: discardRecoveryPostProcessResources,
    registerBuiltinPostProcess(id: string, entry: PostProcessShaderEntry): () => void {
      // D-3: eager-create params UBO at register time + fail-fast
      // byteSize / defaultValue validation (q5=A).
      let paramsBuffer: Buffer | undefined;
      try {
        if (id !== 'forgeax.taa-resolve' && entry.params !== undefined) {
          const { byteSize, defaultValue } = entry.params;
          if (byteSize < 16 || defaultValue.length !== byteSize) {
            throw new PostProcessError({
              code: 'params-size-mismatch',
              detail: { byteSize, actualLength: defaultValue.length },
            });
          }
        }
        const size = paramsByteSize(id, entry);
        if (size) paramsBuffer = createParamsBuffer(internals.device, id, entry, size);
        if (builtinPostProcessEntries.has(id)) {
          throw new PostProcessError({
            code: 'post-process-already-registered',
            detail: { id },
          });
        }
        builtinPostProcessEntries.set(id, entry);
        if (paramsBuffer !== undefined)
          postProcessParamsBuffers = new Map(postProcessParamsBuffers).set(id, paramsBuffer);
        const registeredModuleLabel = isDeferredPostProcessEntry(entry)
          ? undefined
          : postProcessShaderModuleLabel(entry);
        let registered = true;
        return () => {
          if (!registered) return;
          registered = false;
          if (builtinPostProcessEntries.get(id) !== entry) return;
          builtinPostProcessEntries.delete(id);
          const current = postProcessParamsBuffers.get(id);
          if (current !== undefined) {
            const duplicates = repeated.get(current);
            if (duplicates !== undefined) repeated.delete(current);
            retirePostProcessParams(
              duplicates === undefined ? [current] : [current, ...duplicates.slots],
            );
            postProcessParamsBuffers = new Map(postProcessParamsBuffers);
            postProcessParamsBuffers.delete(id);
          }
          const source =
            registeredModuleLabel === undefined ? preparedPostProcessSource(entry) : undefined;
          invalidate(
            id,
            registeredModuleLabel ??
              (source === undefined ? undefined : postProcessShaderModuleLabel(source)),
          );
        };
      } catch (cause) {
        if (paramsBuffer !== undefined) internals.device.destroyBuffer(paramsBuffer);
        throw cause;
      }
    },
  };
}
