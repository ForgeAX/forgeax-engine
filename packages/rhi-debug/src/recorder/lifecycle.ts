// @forgeax/engine-rhi-debug/src/recorder/lifecycle -- capture state and snapshot lifecycle.

/// <reference types="@webgpu/types" />

import { err as makeErr, ok as makeOk, type Result } from '@forgeax/engine-types';
import { recordReplayCapabilities } from '../capabilities';
import { createRhiDebugError, debugFailure, type RhiDebugError } from '../errors';
import { digestBytesAsync } from '../protocol/codec';
import { handleAccess } from '../protocol/event-semantics';
import {
  readbackBufferBytes,
  readbackBufferBytesBatch,
  readbackTexturePixels,
  readbackTexturePixelsBatch,
} from '../readback';
import { isDepth32FloatCopySource, readbackDepthTexture } from '../readback-depth';
import { computeTextureLayout, projectTextureExtent } from '../texel-layout';
import type { HandleId, RhiCallEvent } from '../types';
import {
  isMappableBuffer,
  isSnapshottableTexture,
  pushSnapshotEvent,
  type RecordedFrame,
  type RecorderInternal,
  RecorderState,
  retainsCaptureBootstrap,
  SNAPSHOT_RESOURCE_BATCH_SIZE,
  SNAPSHOT_STAGING_BYTES,
  SNAPSHOT_TIMEOUT_MS,
  type SnapshotProgress,
  type SnapshotResourceDescriptor,
  snapshotProgressDetail,
  snapshotResourceBytes,
  snapshotStageOf,
  snapshotTimeoutDetail,
} from './core';
import { flushDeferredAccelerationStructureBuilds } from './encoder';

const NO_CURRENT_RESOURCE = {
  currentHandleId: null,
  currentKind: null,
  currentSizeBytes: null,
} as const satisfies Partial<SnapshotProgress>;

type LiveResourceEntry = [
  HandleId,
  SnapshotResourceDescriptor & { readonly resource: GPUBuffer | GPUTexture },
];

export function createRecorderLifecycle(s: RecorderInternal) {
  function advanceProgress(next: (progress: SnapshotProgress) => Partial<SnapshotProgress>): void {
    if (s.snapshotProgress !== undefined) {
      s.snapshotProgress = { ...s.snapshotProgress, ...next(s.snapshotProgress) };
    }
  }

  function startProgressResource(
    handleId: HandleId,
    kind: 'buffer' | 'texture',
    sizeBytes: number | null,
  ): void {
    advanceProgress(() => ({
      stage: 'resource-readback',
      currentHandleId: handleId,
      currentKind: kind,
      currentSizeBytes: sizeBytes,
    }));
  }

  function completeProgressResource(): void {
    advanceProgress((progress) => ({
      completedResources: progress.completedResources + 1,
      ...NO_CURRENT_RESOURCE,
    }));
  }

  function skipProgressResource(): void {
    advanceProgress((progress) => ({
      skippedResources: progress.skippedResources + 1,
      ...NO_CURRENT_RESOURCE,
    }));
  }

  async function storeSnapshotBlob(
    handleId: HandleId,
    kind: 'buffer' | 'texture',
    bytes: ArrayBuffer,
    isCurrent: () => boolean,
  ) {
    advanceProgress(() => ({
      stage: 'resource-hash',
      currentHandleId: handleId,
      currentKind: kind,
      currentSizeBytes: bytes.byteLength,
    }));
    const hash = await digestBytesAsync(new Uint8Array(bytes));
    if (!isCurrent()) return undefined;
    if (!s.blobPool.has(hash)) s.blobPool.set(hash, bytes);
    return hash;
  }

  function arm(frames: number): Result<void, RhiDebugError> {
    if (
      s.state === RecorderState.Armed ||
      s.state === RecorderState.Snapshotting ||
      s.state === RecorderState.Recording
    ) {
      return debugFailure('capture-busy', {
        stage: 'capture',
        cause: 'arm() called while the recorder is already capturing',
      });
    }
    if (s.state === RecorderState.Error) {
      return debugFailure('capture-unavailable', {
        stage: 'capture',
        cause: 'the recorder is in an error state; dispose the failed capture before re-arming',
      });
    }

    flushDeferredAccelerationStructureBuilds(s);
    s.bootstrapCreates.releaseCapture();
    s.state = RecorderState.Armed;
    s._skipRecord = false;
    s.snapshotGeneration += 1;
    s.requestedFrames = frames;
    s.recordedFrames = 0;
    s.events = [];
    s.blobPool = new Map();
    s.snapshotSeededHandles.clear();
    s.omittedSeeds = new Set();
    s.snapshotProgress = undefined;
    s.frameIdx = 0;
    s.bootstrap = true;
    s.valid = true;
    return makeOk(undefined);
  }

  function onFrameEnd(): void {
    if (s.frameEndReleases.length > 0) {
      const releases = s.frameEndReleases;
      s.frameEndReleases = [];
      for (const release of releases) release();
    }
    if (s.state === RecorderState.Idle) {
      s.frameIdx++;
      s.bootstrap = false;
      return;
    }
    if (s.state === RecorderState.Snapshotting) {
      s.bootstrap = false;
      return;
    }
    if (s.state === RecorderState.Armed) {
      s.state = RecorderState.Recording;
      s.bootstrap = false;
    }
    if (s.state === RecorderState.Recording) {
      s.events.push({ kind: 'frameMark', frameIdx: s.frameIdx });
      s.recordedFrames++;
      s.frameIdx++;
      if (s.recordedFrames >= s.requestedFrames) s.state = RecorderState.Idle;
      return;
    }
    s.frameIdx++;
  }

  function readFrame(): RecordedFrame | RhiDebugError | undefined {
    if (s.events.length === 0) return undefined;

    const prefix = s.bootstrapCreates.framePrefix(s.events);
    if (typeof prefix === 'string') {
      const missing = prefix;
      const referencingEventIndex = s.events.findIndex((event) =>
        handleAccess(event).read.includes(missing),
      );
      const referencingEventKind = s.events[referencingEventIndex]?.kind;
      let referencingCreate: [HandleId, RhiCallEvent] | undefined;
      for (const recipe of s.bootstrapCreates.entries()) {
        if (handleAccess(recipe[1]).read.includes(missing)) {
          referencingCreate = recipe;
          break;
        }
      }
      return createRhiDebugError('tape-invalid', {
        stage: 'validate',
        cause: `handleId '${missing}' has no create event in bootstrap table; referenced by event ${referencingEventIndex} (${referencingEventKind ?? 'unknown'}) and bootstrap ${referencingCreate?.[0] ?? 'unknown'} (${referencingCreate?.[1].kind ?? 'unknown'})`,
        handleId: missing,
        eventIndex: referencingEventIndex,
      });
    }

    return {
      caps: {
        ...(s.recordedCaps ?? {
          canvasFormat: 'bgra8unorm' as GPUTextureFormat,
          canvasColorSpace: 'srgb' as const,
          ...recordReplayCapabilities(s.deviceCapabilities),
        }),
        ...s.canvasConfiguration,
      },
      prefix,
      events: s.events,
      bootstrapCreates: s.bootstrapCreates,
      omittedSeeds: s.omittedSeeds,
      blobPool: s.blobPool,
    };
  }

  function getState(): string {
    return s.state;
  }
  function getEvents(): readonly RhiCallEvent[] {
    return s.events;
  }
  function getBlobPool(): ReadonlyMap<string, ArrayBuffer> {
    return s.blobPool;
  }

  function transitionToError(): void {
    if (
      s.state === RecorderState.Recording ||
      s.state === RecorderState.Armed ||
      s.state === RecorderState.Snapshotting
    ) {
      s.state = RecorderState.Error;
      s.snapshotGeneration += 1;
      s._skipRecord = false;
      s.valid = false;
    }
  }

  function releaseTape(): void {
    if (s.state !== RecorderState.Idle) return;
    s.events = [];
    s.blobPool = new Map();
    s.bootstrapCreates.releaseCapture();
  }

  function disposeError(): void {
    if (s.state === RecorderState.Error) {
      s.state = RecorderState.Idle;
      s.snapshotGeneration += 1;
      s._skipRecord = false;
      s.events = [];
      s.blobPool = new Map();
      s.bootstrapCreates.releaseCapture();
      s.valid = true;
      s.snapshotProgress = undefined;
    }
  }

  async function readTextureSlices(
    device: GPUDevice,
    handleId: HandleId,
    entry: LiveResourceEntry[1],
    snapshotIsActive: () => boolean,
  ): Promise<Result<ArrayBuffer, RhiDebugError>> {
    const fail = (hint: string) =>
      debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: `copy: ${hint}`,
        handleId,
      });
    const cancelled = () =>
      debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause:
          'snapshot was cancelled after a timeout or recorder error; discard this capture and retry',
        handleId,
      });
    const extent = projectTextureExtent(entry.size);
    if (extent === undefined) return fail('the texture descriptor has invalid dimensions');
    const { width, height, layerCount } = extent;
    const layout = computeTextureLayout(
      entry.format,
      width,
      height,
      layerCount,
      entry.mipLevelCount ?? 1,
    );
    if (layout === undefined) {
      return fail(
        `format '${entry.format}' has no byte layout; the snapshot gate should have skipped it`,
      );
    }
    try {
      const blob = new Uint8Array(layout.totalBytes);
      const texture = entry.resource as GPUTexture;
      for (const slice of layout.slices) {
        if (!snapshotIsActive()) return cancelled();
        const depth =
          entry.format === 'depth32float'
            ? await readbackDepthTexture(
                device,
                texture,
                slice.width,
                slice.height,
                slice.mip,
                slice.layer,
                layerCount > 1 || entry.textureBindingViewDimension === '2d-array',
                () => !snapshotIsActive(),
                isDepth32FloatCopySource(entry.format, entry.usage),
              )
            : undefined;
        if (depth !== undefined && !depth.ok) return depth;
        const sub =
          depth?.value ??
          (await readbackTexturePixels(device, texture, slice.width, slice.height, {
            bytesPerBlock: layout.bytesPerBlock,
            blockWidth: layout.blockWidth,
            blockHeight: layout.blockHeight,
            mipLevel: slice.mip,
            baseArrayLayer: slice.layer,
          }));
        if (!snapshotIsActive()) return cancelled();
        blob.set(sub.subarray(0, slice.byteLength), slice.byteOffset);
      }
      return makeOk(blob.buffer as ArrayBuffer);
    } catch (e) {
      return fail(`readbackTexturePixels failed: ${String(e)}`);
    }
  }

  async function snapshotResource(
    handleId: HandleId,
    snapshotGeneration?: number,
  ): Promise<Result<{ handleId: HandleId; dataHash: string }, RhiDebugError>> {
    const fail = (stage: 'copy' | 'map' | 'store', hint: string) =>
      debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: `${stage}: ${hint}`,
        handleId,
      });
    const entry = s.descriptorTable.get(handleId);
    if (entry === undefined) {
      return fail(
        'copy',
        `no live resource registered for handleId '${handleId}'; it may have been destroyed or never created through the recorder`,
      );
    }
    if (retainsCaptureBootstrap(s)) s.bootstrapCreates.retainHandle(handleId);
    const device = s.capturedDevice;
    if (device === undefined) {
      return fail('copy', 'no GPUDevice is attached to this recorder');
    }

    const snapshotIsActive = () =>
      s.descriptorTable.has(handleId) &&
      (snapshotGeneration === undefined ||
        (s.state === RecorderState.Snapshotting && s.snapshotGeneration === snapshotGeneration));
    const cancelled = () =>
      debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause:
          'snapshot was cancelled after a timeout or recorder error; discard this capture and retry',
        handleId,
      });

    let bytes: ArrayBuffer;
    const prevSkip = s._skipRecord;
    s._skipRecord = true;
    try {
      if (entry.kind === 'buffer') {
        const size = typeof entry.size === 'number' ? entry.size : 0;
        const res = await readbackBufferBytes(device, entry.resource as GPUBuffer, size);
        if (!res.ok) return fail(snapshotStageOf(res.error), res.error.hint);
        bytes = res.value;
        if (!snapshotIsActive()) return cancelled();
      } else {
        const read = await readTextureSlices(device, handleId, entry, snapshotIsActive);
        if (!read.ok) return read;
        bytes = read.value;
      }
    } finally {
      if (snapshotGeneration === undefined || s.snapshotGeneration === snapshotGeneration) {
        s._skipRecord = prevSkip;
      }
    }

    let dataHash: string;
    try {
      const stored = await storeSnapshotBlob(handleId, entry.kind, bytes, snapshotIsActive);
      if (stored === undefined) return cancelled();
      dataHash = stored;
    } catch (e) {
      return fail('store', `storeBlob failed: ${String(e)}`);
    }

    pushSnapshotEvent(s, { kind: 'initialData', handleId, dataHash });
    s.snapshotSeededHandles.add(handleId);
    return makeOk({ handleId, dataHash });
  }

  function selectSnapshotCandidates(maxResourceBytes: number): LiveResourceEntry[] {
    const candidates: LiveResourceEntry[] = [];
    for (const [handleId, entry] of s.descriptorTable.entries()) {
      if (entry.kind === 'buffer' && isMappableBuffer(entry.usage)) {
        skipProgressResource();
        continue;
      }
      if (
        entry.kind === 'texture' &&
        !isSnapshottableTexture(entry.format, entry.size, entry.sampleCount)
      ) {
        skipProgressResource();
        continue;
      }
      if (snapshotResourceBytes(entry).payload > maxResourceBytes) {
        s.omittedSeeds.add(handleId);
        skipProgressResource();
        continue;
      }
      candidates.push([handleId, entry]);
    }
    return candidates;
  }

  async function commitBatchedSnapshot(
    handleId: HandleId,
    resourceKind: 'buffer' | 'texture',
    bytes: ArrayBuffer | undefined,
    snapshotIsActive: () => boolean,
  ): Promise<Result<void, RhiDebugError>> {
    if (bytes === undefined) {
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: `the batched GPU readback returned no bytes for a live ${resourceKind}`,
        handleId,
        resourceKind,
      });
    }
    const dataHash = await storeSnapshotBlob(handleId, resourceKind, bytes, snapshotIsActive);
    if (dataHash === undefined) {
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: 'snapshot was cancelled while live resources were being seeded',
      });
    }
    pushSnapshotEvent(s, { kind: 'initialData', handleId, dataHash });
    s.snapshotSeededHandles.add(handleId);
    completeProgressResource();
    return makeOk(undefined);
  }

  async function snapshotBufferBatch(
    device: GPUDevice,
    batchEntries: readonly LiveResourceEntry[],
    snapshotIsActive: () => boolean,
  ): Promise<Result<void, RhiDebugError>> {
    const prevSkip = s._skipRecord;
    s._skipRecord = true;
    let batch: Awaited<ReturnType<typeof readbackBufferBytesBatch>>;
    try {
      batch = await readbackBufferBytesBatch(
        device,
        batchEntries.map(([handleId, entry]) => ({
          handleId,
          buffer: entry.resource as GPUBuffer,
          size: typeof entry.size === 'number' ? entry.size : 0,
        })),
        {
          onResourceStart: (handleId) => {
            const entry = s.descriptorTable.get(handleId);
            if (entry !== undefined) {
              startProgressResource(
                handleId,
                'buffer',
                typeof entry.size === 'number' ? entry.size : null,
              );
            }
          },
          isCancelled: () => !snapshotIsActive(),
        },
      );
    } finally {
      if (snapshotIsActive()) s._skipRecord = prevSkip;
    }
    if (!batch.ok) return batch;
    if (!snapshotIsActive()) {
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: 'snapshot was cancelled while live resources were being seeded',
      });
    }
    for (const [handleId] of batchEntries) {
      const committed = await commitBatchedSnapshot(
        handleId,
        'buffer',
        batch.value.get(handleId),
        snapshotIsActive,
      );
      if (!committed.ok) return committed;
    }
    return makeOk(undefined);
  }

  async function snapshotTextureBatch(
    device: GPUDevice,
    batchEntries: readonly LiveResourceEntry[],
    snapshotGeneration: number,
    snapshotIsActive: () => boolean,
  ): Promise<Result<void, RhiDebugError>> {
    const cancelledResult = () =>
      debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: 'snapshot was cancelled while live resources were being seeded',
      });
    for (const [handleId, entry] of batchEntries) {
      if (entry.format !== 'depth32float') continue;
      if (!s.descriptorTable.has(handleId)) {
        skipProgressResource();
        continue;
      }
      startProgressResource(handleId, 'texture', null);
      const depth = await snapshotResource(handleId, snapshotGeneration);
      if (!snapshotIsActive()) return cancelledResult();
      if (!s.descriptorTable.has(handleId)) {
        skipProgressResource();
        continue;
      }
      if (!depth.ok) return depth;
      completeProgressResource();
    }
    const colorEntries = batchEntries.filter(([handleId, entry]) => {
      if (entry.format === 'depth32float') return false;
      if (s.descriptorTable.has(handleId)) return true;
      skipProgressResource();
      return false;
    });
    const requests = colorEntries
      .filter(([handleId]) => !s.tinyTextureShadow.has(handleId))
      .map(([handleId, entry]) => {
        const extent = projectTextureExtent(entry.size);
        if (extent === undefined) throw new Error(`texture '${handleId}' has invalid dimensions`);
        const layout = computeTextureLayout(
          entry.format,
          extent.width,
          extent.height,
          extent.layerCount,
          entry.mipLevelCount ?? 1,
        );
        if (layout === undefined) {
          throw new Error(`texture '${handleId}' has no snapshottable byte layout`);
        }
        return {
          handleId,
          texture: entry.resource as GPUTexture,
          bytesPerBlock: layout.bytesPerBlock,
          blockWidth: layout.blockWidth,
          blockHeight: layout.blockHeight,
          totalBytes: layout.totalBytes,
          slices: layout.slices,
        };
      });
    let batch: Awaited<ReturnType<typeof readbackTexturePixelsBatch>>;
    if (requests.length === 0) {
      batch = makeOk(new Map<HandleId, ArrayBuffer>());
    } else {
      const prevSkip = s._skipRecord;
      s._skipRecord = true;
      try {
        batch = await readbackTexturePixelsBatch(device, requests, {
          onResourceStart: (handleId) => startProgressResource(handleId, 'texture', null),
          isCancelled: () => !snapshotIsActive(),
        });
      } finally {
        if (snapshotIsActive()) s._skipRecord = prevSkip;
      }
    }
    if (!batch.ok) return batch;
    if (!snapshotIsActive()) return cancelledResult();
    for (const [handleId] of colorEntries) {
      if (!s.descriptorTable.has(handleId)) {
        skipProgressResource();
        continue;
      }
      const shadow = s.tinyTextureShadow.get(handleId);
      if (shadow !== undefined) startProgressResource(handleId, 'texture', null);
      const committed = await commitBatchedSnapshot(
        handleId,
        'texture',
        shadow?.slice().buffer ?? batch.value.get(handleId),
        snapshotIsActive,
      );
      if (!committed.ok) return committed;
    }
    return makeOk(undefined);
  }

  function nextSnapshotBatch(
    candidates: readonly LiveResourceEntry[],
    startOffset: number,
  ): { readonly entries: LiveResourceEntry[]; readonly nextOffset: number } {
    let offset = startOffset;
    const first = candidates[offset];
    if (first === undefined) return { entries: [], nextOffset: offset };
    const kind = first[1].kind;
    const entries: LiveResourceEntry[] = [];
    let stagingBytes = 0;
    while (
      offset < candidates.length &&
      entries.length < SNAPSHOT_RESOURCE_BATCH_SIZE &&
      candidates[offset]?.[1].kind === kind
    ) {
      const candidate = candidates[offset];
      if (candidate !== undefined) {
        if (s.descriptorTable.has(candidate[0])) {
          const bytes = snapshotResourceBytes(candidate[1]).staging;
          if (entries.length > 0 && stagingBytes + bytes > SNAPSHOT_STAGING_BYTES) break;
          entries.push(candidate);
          stagingBytes += bytes;
        } else {
          skipProgressResource();
        }
      }
      offset += 1;
    }
    return { entries, nextOffset: offset };
  }

  async function runSnapshotAllLiveResources(
    snapshotGeneration: number,
    maxResourceBytes: number,
  ): Promise<Result<void, RhiDebugError>> {
    s.snapshotProgress = {
      startedAt: Date.now(),
      stage: 'queue-drain',
      totalResources: s.descriptorTable.size,
      completedResources: 0,
      skippedResources: 0,
      ...NO_CURRENT_RESOURCE,
    };

    const candidates = selectSnapshotCandidates(maxResourceBytes);
    for (const [handleId] of candidates) s.bootstrapCreates.retainHandle(handleId);

    const device = s.capturedDevice;
    if (device !== undefined && candidates.length > 0) {
      const prevSkip = s._skipRecord;
      s._skipRecord = true;
      try {
        await device.queue.onSubmittedWorkDone();
      } finally {
        if (s.snapshotGeneration === snapshotGeneration) s._skipRecord = prevSkip;
      }
      advanceProgress(() => ({ stage: 'resource-readback' }));
      if (s.state !== RecorderState.Snapshotting || s.snapshotGeneration !== snapshotGeneration) {
        return debugFailure('capture-snapshot-failed', {
          stage: 'snapshot',
          cause: 'snapshot was cancelled while queued GPU work was draining',
        });
      }
    }

    const snapshotIsActive = () =>
      s.state === RecorderState.Snapshotting && s.snapshotGeneration === snapshotGeneration;

    if (device === undefined) {
      for (const [handleId, entry] of candidates) {
        startProgressResource(
          handleId,
          entry.kind,
          entry.kind === 'buffer' && typeof entry.size === 'number' ? entry.size : null,
        );
        const result = await snapshotResource(handleId, snapshotGeneration);
        if (!result.ok) return result;
        completeProgressResource();
      }
    } else {
      let offset = 0;
      while (offset < candidates.length) {
        const { entries: batchEntries, nextOffset } = nextSnapshotBatch(candidates, offset);
        offset = nextOffset;
        if (batchEntries.length === 0) continue;
        const kind = batchEntries[0]?.[1].kind ?? 'buffer';
        advanceProgress(() => ({
          stage: 'resource-readback',
          currentHandleId: batchEntries[0]?.[0] ?? null,
          currentKind: kind,
          currentSizeBytes:
            kind === 'buffer' && typeof batchEntries[0]?.[1].size === 'number'
              ? batchEntries[0][1].size
              : null,
        }));
        const step =
          kind === 'buffer'
            ? await snapshotBufferBatch(device, batchEntries, snapshotIsActive)
            : await snapshotTextureBatch(
                device,
                batchEntries,
                snapshotGeneration,
                snapshotIsActive,
              );
        if (!step.ok) return step;
        if (!snapshotIsActive()) {
          return debugFailure('capture-snapshot-failed', {
            stage: 'snapshot',
            cause: 'snapshot was cancelled while live resources were being seeded',
          });
        }
      }
    }

    advanceProgress(() => NO_CURRENT_RESOURCE);
    if (s.state !== RecorderState.Snapshotting || s.snapshotGeneration !== snapshotGeneration) {
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: 'snapshot was cancelled before the full live-resource table was seeded',
      });
    }
    s.state = RecorderState.Recording;
    return makeOk(undefined);
  }

  async function snapshotAllLiveResources(
    timeoutMs = SNAPSHOT_TIMEOUT_MS,
    maxResourceBytes = Infinity,
  ): Promise<Result<void, RhiDebugError>> {
    if (s.state !== RecorderState.Armed && s.state !== RecorderState.Recording) {
      return debugFailure('capture-unavailable', {
        stage: 'capture',
        cause: `snapshotAllLiveResources() called in '${s.state}' state; call arm() first`,
      });
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: `snapshotTimeoutMs must be a positive finite number; got ${String(timeoutMs)}`,
      });
    }

    s.state = RecorderState.Snapshotting;
    const snapshotGeneration = ++s.snapshotGeneration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = () =>
      createRhiDebugError('capture-timeout', snapshotTimeoutDetail(s.snapshotProgress, timeoutMs));
    const timeoutResult = new Promise<Result<void, RhiDebugError>>((resolve) => {
      timer = setTimeout(() => {
        if (s.state === RecorderState.Snapshotting && s.snapshotGeneration === snapshotGeneration) {
          transitionToError();
        }
        resolve(makeErr(timeoutError()));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([
        runSnapshotAllLiveResources(snapshotGeneration, maxResourceBytes),
        timeoutResult,
      ]);
      if (
        !result.ok &&
        s.state === RecorderState.Snapshotting &&
        s.snapshotGeneration === snapshotGeneration
      ) {
        transitionToError();
      }
      return result;
    } catch (error) {
      const progress =
        s.snapshotGeneration === snapshotGeneration
          ? snapshotProgressDetail(s.snapshotProgress)
          : undefined;
      if (s.state === RecorderState.Snapshotting && s.snapshotGeneration === snapshotGeneration) {
        transitionToError();
      }
      return debugFailure('capture-snapshot-failed', {
        stage: 'snapshot',
        cause: String(error),
        ...(progress === undefined ? {} : { progress }),
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    arm,
    onFrameEnd,
    readFrame,
    getState,
    getEvents,
    getBlobPool,
    transitionToError,
    disposeError,
    releaseTape,
    snapshotResource,
    snapshotAllLiveResources,
  };
}
