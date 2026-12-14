/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import { projectWebGpuDescriptor } from '../internal/webgpu-dictionaries';
import type { BootstrapResource, RhiCallEvent, Tape } from '../protocol/types';
import { projectTextureExtent, textureBlockLayout } from '../texel-layout';
import type { ResourceTable } from './resources';

const BUFFER_MAP_READ = 0x1;
const BUFFER_MAP_WRITE = 0x2;
const BUFFER_COPY_SRC = 0x4;
const BUFFER_COPY_DST = 0x8;
const TEXTURE_COPY_SRC = 0x1;
const TEXTURE_COPY_DST = 0x2;

const DESTROY_KINDS = new Set<RhiCallEvent['kind']>([
  'destroyBuffer',
  'destroyTexture',
  'destroyQuerySet',
]);

interface TextureCopy {
  readonly mipLevel: number;
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
}

interface RestoredBuffer {
  readonly handleId: string;
  readonly size: number;
  readonly pristine: GPUBuffer;
}

interface RestoredTexture {
  readonly handleId: string;
  readonly bytes: number;
  readonly copies: readonly TextureCopy[];
  readonly pristine: GPUTexture;
}

export interface SteadyRestoreSummary {
  readonly buffers: number;
  readonly textures: number;
  readonly bytes: number;
  readonly unrestored: readonly string[];
}

export interface SteadySnapshot {
  readonly buffers: readonly RestoredBuffer[];
  readonly textures: readonly RestoredTexture[];
  readonly summary: SteadyRestoreSummary;
}

type TextureDesc = {
  readonly size?: unknown;
  readonly format?: string;
  readonly usage?: number;
  readonly mipLevelCount?: number;
  readonly sampleCount?: number;
  readonly dimension?: string;
};

type BufferDesc = { readonly size?: number; readonly usage?: number };

export function steadyBlocker(tape: Tape, retained: ReadonlySet<string>): string | undefined {
  const bootstrap = new Set(tape.bootstrap.map((resource) => resource.handleId));
  for (const event of tape.events) {
    if (!DESTROY_KINDS.has(event.kind)) continue;
    const handleId = (event as { handleId?: unknown }).handleId;
    if (typeof handleId === 'string' && bootstrap.has(handleId)) {
      return `event ${event.kind} destroys bootstrap resource ${handleId}`;
    }
  }
  for (const resource of tape.bootstrap) {
    if (retained.has(resource.handleId)) continue;
    if (resource.kind === 'acceleration-structure') {
      return `bootstrap acceleration structure ${resource.handleId} is rebuilt per replay`;
    }
    const usage = (resource.create as { desc?: BufferDesc }).desc?.usage ?? 0;
    if (resource.kind === 'buffer' && usage & BUFFER_MAP_WRITE) {
      return `bootstrap buffer ${resource.handleId} is mappable for writing`;
    }
  }
  return undefined;
}

export function steadyRetainedHandles(tape: Tape, retained: ReadonlySet<string>): Set<string> {
  const kept = new Set(retained);
  for (const resource of tape.bootstrap) kept.add(resource.handleId);
  return kept;
}

export function withSteadyCopyUsage(event: RhiCallEvent): RhiCallEvent {
  if (event.kind === 'createBuffer') {
    const usage = event.desc.usage;
    if (usage & (BUFFER_MAP_READ | BUFFER_MAP_WRITE)) return event;
    return { ...event, desc: { ...event.desc, usage: usage | BUFFER_COPY_SRC | BUFFER_COPY_DST } };
  }
  if (event.kind === 'createTexture') {
    if ((event.desc.sampleCount ?? 1) > 1) return event;
    const usage = event.desc.usage;
    return {
      ...event,
      desc: { ...event.desc, usage: usage | TEXTURE_COPY_SRC | TEXTURE_COPY_DST },
    };
  }
  return event;
}

export function snapshotSteadyState(
  device: GPUDevice,
  table: ResourceTable,
  tape: Tape,
  retained: ReadonlySet<string>,
): Result<SteadySnapshot, RhiDebugError> {
  const buffers: RestoredBuffer[] = [];
  const textures: RestoredTexture[] = [];
  const unrestored: string[] = [];
  const snapshot = (): SteadySnapshot => ({
    buffers,
    textures,
    summary: summarize(buffers, textures, unrestored),
  });
  let encoder: GPUCommandEncoder;
  try {
    encoder = device.createCommandEncoder({ label: 'rhi-debug:steady-snapshot' });
  } catch (cause) {
    return steadyFailure(`snapshot encoder: ${String(cause)}`);
  }
  for (const resource of tape.bootstrap) {
    if (retained.has(resource.handleId)) continue;
    const added = snapshotResource(device, table, encoder, resource, {
      buffers,
      textures,
      unrestored,
    });
    if (!added.ok) {
      destroySteadySnapshot(snapshot());
      return added;
    }
  }
  const submitted = submit(device, encoder, 'snapshot');
  if (!submitted.ok) {
    destroySteadySnapshot(snapshot());
    return submitted;
  }
  return ok(snapshot());
}

export function restoreSteadyState(
  device: GPUDevice,
  table: ResourceTable,
  snapshot: SteadySnapshot,
): Result<void, RhiDebugError> {
  if (snapshot.buffers.length === 0 && snapshot.textures.length === 0) return ok(undefined);
  let encoder: GPUCommandEncoder;
  try {
    encoder = device.createCommandEncoder({ label: 'rhi-debug:steady-restore' });
  } catch (cause) {
    return steadyFailure(`restore encoder: ${String(cause)}`);
  }
  for (const restored of snapshot.buffers) {
    const live = table.get(restored.handleId)?.resource;
    if (live?.kind !== 'buffer') return steadyFailure(`buffer ${restored.handleId} was released`);
    encoder.copyBufferToBuffer(restored.pristine, 0, live.value, 0, restored.size);
  }
  for (const restored of snapshot.textures) {
    const live = table.get(restored.handleId)?.resource;
    if (live?.kind !== 'texture') return steadyFailure(`texture ${restored.handleId} was released`);
    copyTexture(encoder, restored.pristine, live.value, restored.copies);
  }
  return submit(device, encoder, 'restore');
}

export function destroySteadySnapshot(snapshot: SteadySnapshot): void {
  for (const restored of snapshot.buffers) restored.pristine.destroy();
  for (const restored of snapshot.textures) restored.pristine.destroy();
}

interface SnapshotSink {
  readonly buffers: RestoredBuffer[];
  readonly textures: RestoredTexture[];
  readonly unrestored: string[];
}

function snapshotResource(
  device: GPUDevice,
  table: ResourceTable,
  encoder: GPUCommandEncoder,
  resource: BootstrapResource,
  sink: SnapshotSink,
): Result<void, RhiDebugError> {
  const live = table.get(resource.handleId)?.resource;
  if (resource.kind === 'buffer' && live?.kind === 'buffer') {
    const desc = (resource.create as { desc?: BufferDesc }).desc ?? {};
    if ((desc.usage ?? 0) & BUFFER_MAP_READ) return ok(undefined);
    const size = desc.size ?? 0;
    if (size === 0) return ok(undefined);
    let pristine: GPUBuffer;
    try {
      pristine = device.createBuffer({ size, usage: BUFFER_COPY_SRC | BUFFER_COPY_DST });
    } catch (cause) {
      return steadyFailure(`pristine buffer ${resource.handleId}: ${String(cause)}`);
    }
    encoder.copyBufferToBuffer(live.value, 0, pristine, 0, size);
    sink.buffers.push({ handleId: resource.handleId, size, pristine });
    return ok(undefined);
  }
  if (resource.kind === 'texture' && live?.kind === 'texture') {
    const desc = (resource.create as { desc?: TextureDesc }).desc ?? {};
    const copies = textureCopies(desc);
    if ((desc.sampleCount ?? 1) > 1 || copies === undefined) {
      sink.unrestored.push(resource.handleId);
      return ok(undefined);
    }
    let pristine: GPUTexture;
    try {
      pristine = device.createTexture(
        projectWebGpuDescriptor('texture', {
          ...desc,
          usage: TEXTURE_COPY_SRC | TEXTURE_COPY_DST,
          viewFormats: [],
        }),
      );
    } catch (cause) {
      return steadyFailure(`pristine texture ${resource.handleId}: ${String(cause)}`);
    }
    copyTexture(encoder, live.value, pristine, copies);
    sink.textures.push({
      handleId: resource.handleId,
      bytes: textureBytes(desc, copies),
      copies,
      pristine,
    });
  }
  return ok(undefined);
}

export function textureCopies(desc: TextureDesc): TextureCopy[] | undefined {
  const extent = projectTextureExtent(desc.size);
  const block = textureBlockLayout(desc.format as GPUTextureFormat | undefined);
  if (extent === undefined || block === undefined) return undefined;
  const is3d = desc.dimension === '3d';
  const copies: TextureCopy[] = [];
  for (let mip = 0; mip < Math.max(1, desc.mipLevelCount ?? 1); mip++) {
    const width = Math.max(1, extent.width >> mip);
    const height = Math.max(1, extent.height >> mip);
    copies.push({
      mipLevel: mip,
      width: Math.ceil(width / block.blockWidth) * block.blockWidth,
      height: Math.ceil(height / block.blockHeight) * block.blockHeight,
      depthOrArrayLayers: is3d ? Math.max(1, extent.layerCount >> mip) : extent.layerCount,
    });
  }
  return copies;
}

function textureBytes(desc: TextureDesc, copies: readonly TextureCopy[]): number {
  const block = textureBlockLayout(desc.format as GPUTextureFormat | undefined);
  if (block === undefined) return 0;
  let bytes = 0;
  for (const copy of copies) {
    bytes +=
      (copy.width / block.blockWidth) *
      (copy.height / block.blockHeight) *
      block.bytesPerBlock *
      copy.depthOrArrayLayers;
  }
  return bytes;
}

function copyTexture(
  encoder: GPUCommandEncoder,
  source: GPUTexture,
  destination: GPUTexture,
  copies: readonly TextureCopy[],
): void {
  for (const copy of copies) {
    encoder.copyTextureToTexture(
      { texture: source, mipLevel: copy.mipLevel, origin: { x: 0, y: 0, z: 0 } },
      { texture: destination, mipLevel: copy.mipLevel, origin: { x: 0, y: 0, z: 0 } },
      { width: copy.width, height: copy.height, depthOrArrayLayers: copy.depthOrArrayLayers },
    );
  }
}

function submit(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  stage: string,
): Result<void, RhiDebugError> {
  try {
    device.queue.submit([encoder.finish()]);
    return ok(undefined);
  } catch (cause) {
    return steadyFailure(`${stage} submit: ${String(cause)}`);
  }
}

function summarize(
  buffers: readonly RestoredBuffer[],
  textures: readonly RestoredTexture[],
  unrestored: readonly string[],
): SteadyRestoreSummary {
  let bytes = 0;
  for (const restored of buffers) bytes += restored.size;
  for (const restored of textures) bytes += restored.bytes;
  return { buffers: buffers.length, textures: textures.length, bytes, unrestored };
}

function steadyFailure(cause: string): Result<never, RhiDebugError> {
  return debugFailure('replay-event-failed', {
    eventIndex: -1,
    kind: 'steady-restore',
    stage: 'submit',
    cause,
  });
}
