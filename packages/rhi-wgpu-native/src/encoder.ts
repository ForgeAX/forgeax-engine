import { textureCopyOrigin } from '@forgeax/engine-rhi';
// Command recording. Encoders record a JSON command list (the addon's `desc::Command`
// shape) and the addon replays it into one wgpu encoder at `finish()`; pass encoders
// append to their parent's list. Recorded objects stay referenced until `finish()` so a
// garbage collection cannot release a native object a pending recording names.

import type { NativeGPUDevice } from './gpu';
import {
  color,
  extent,
  hideReference,
  idOf,
  type NativeAccelerationStructure,
  NativeGPUObject,
  type NativeGPUTexture,
  NativeGPUTextureView,
} from './objects';

type Command = Record<string, unknown> & { readonly op: string };

function attachmentOf(view: GPUTextureView | GPUTexture): {
  readonly format: GPUTextureFormat;
  readonly sampleCount: number;
} {
  if (view instanceof NativeGPUTextureView) {
    return { format: view.format, sampleCount: view.texture.sampleCount };
  }
  return view as unknown as NativeGPUTexture;
}

function dynamicOffsets(
  offsets: Iterable<number> | Uint32Array | undefined,
  start?: number,
  length?: number,
): number[] {
  if (offsets === undefined) return [];
  const all = Array.from(offsets);
  return start === undefined ? all : all.slice(start, start + (length ?? all.length - start));
}

/** Packed little-endian TLAS instance record: u32 blasId + 12*f32 transform + u32 customIndex + u32 mask. */
export const TLAS_BINARY_INSTANCE_BYTES = 60;

class Recorder {
  readonly commands: Command[] = [];
  readonly refs: unknown[] = [];
  tlasBinaryChunks: Uint8Array[] = [];
  tlasBinaryBytes = 0;
  finished = false;

  declare readonly device: NativeGPUDevice;
  constructor(device: NativeGPUDevice) {
    hideReference(this, 'device', device);
  }

  appendTlasBinary(instances: TlasBuild['instances']): {
    readonly binaryOffset: number;
    readonly binaryCount: number;
  } {
    const count = instances.length;
    const offset = this.tlasBinaryBytes;
    if (count === 0) return { binaryOffset: offset, binaryCount: 0 };
    const bytes = new Uint8Array(count * TLAS_BINARY_INSTANCE_BYTES);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < count; i++) {
      const inst = instances[i] as TlasBuild['instances'][number];
      const base = i * TLAS_BINARY_INSTANCE_BYTES;
      view.setUint32(base, inst.blas.nativeId, true);
      const t = inst.transform;
      for (let m = 0; m < 12; m++) {
        view.setFloat32(base + 4 + m * 4, t[m] ?? 0, true);
      }
      view.setUint32(base + 52, inst.customIndex >>> 0, true);
      view.setUint32(base + 56, inst.mask & 0xff, true);
    }
    this.tlasBinaryChunks.push(bytes);
    this.tlasBinaryBytes += bytes.byteLength;
    return { binaryOffset: offset, binaryCount: count };
  }

  takeTlasBinary(): Uint8Array | undefined {
    if (this.tlasBinaryBytes === 0) return undefined;
    if (this.tlasBinaryChunks.length === 1) return this.tlasBinaryChunks[0];
    const combined = new Uint8Array(this.tlasBinaryBytes);
    let offset = 0;
    for (const chunk of this.tlasBinaryChunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }

  push(command: Command, ...refs: unknown[]): void {
    if (this.finished) {
      this.device.native.reportValidationError(`'${command.op}' recorded on a finished encoder`);
      this.device.touch();
      return;
    }
    this.commands.push(command);
    for (const ref of refs) if (ref !== null && ref !== undefined) this.refs.push(ref);
  }
}

class EncoderCommands {
  label = '';
  constructor(protected readonly recorder: Recorder) {}

  pushDebugGroup(label: string): void {
    this.recorder.push({ op: 'pushDebugGroup', label });
  }

  popDebugGroup(): void {
    this.recorder.push({ op: 'popDebugGroup' });
  }

  insertDebugMarker(label: string): void {
    this.recorder.push({ op: 'insertDebugMarker', label });
  }
}

class ProgrammableCommands extends EncoderCommands {
  setBindGroup(
    index: number,
    bindGroup: GPUBindGroup | null,
    offsets?: Iterable<number> | Uint32Array,
    start?: number,
    length?: number,
  ): void {
    this.recorder.push(
      {
        op: 'setBindGroup',
        index,
        id: bindGroup === null ? null : idOf(bindGroup),
        offsets: dynamicOffsets(offsets, start, length),
      },
      bindGroup,
    );
  }
}

/** Commands shared by render passes and render bundles. */
class RenderCommands extends ProgrammableCommands {
  setPipeline(pipeline: GPURenderPipeline): void {
    this.recorder.push({ op: 'setPipeline', id: idOf(pipeline) }, pipeline);
  }

  setVertexBuffer(slot: number, buffer: GPUBuffer | null, offset = 0, size?: number): void {
    this.recorder.push(
      { op: 'setVertexBuffer', slot, id: buffer === null ? null : idOf(buffer), offset, size },
      buffer,
    );
  }

  setIndexBuffer(buffer: GPUBuffer, format: GPUIndexFormat, offset = 0, size?: number): void {
    this.recorder.push({ op: 'setIndexBuffer', id: idOf(buffer), format, offset, size }, buffer);
  }

  draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0): void {
    this.recorder.push({ op: 'draw', vertexCount, instanceCount, firstVertex, firstInstance });
  }

  drawIndexed(
    indexCount: number,
    instanceCount = 1,
    firstIndex = 0,
    baseVertex = 0,
    firstInstance = 0,
  ): void {
    this.recorder.push({
      op: 'drawIndexed',
      indexCount,
      instanceCount,
      firstIndex,
      baseVertex,
      firstInstance,
    });
  }

  drawIndirect(buffer: GPUBuffer, offset: number): void {
    this.recorder.push({ op: 'drawIndirect', id: idOf(buffer), offset }, buffer);
  }

  drawIndexedIndirect(buffer: GPUBuffer, offset: number): void {
    this.recorder.push({ op: 'drawIndexedIndirect', id: idOf(buffer), offset }, buffer);
  }
}

class NativeRenderPassEncoder extends RenderCommands {
  constructor(
    recorder: Recorder,
    private readonly layout: GPURenderBundleEncoderDescriptor,
  ) {
    super(recorder);
  }

  setViewport(x: number, y: number, w: number, h: number, min: number, max: number): void {
    this.recorder.push({ op: 'setViewport', x, y, w, h, min, max });
  }

  setScissorRect(x: number, y: number, w: number, h: number): void {
    this.recorder.push({ op: 'setScissorRect', x, y, w, h });
  }

  setBlendConstant(value: GPUColor): void {
    this.recorder.push({ op: 'setBlendConstant', color: color(value) });
  }

  setStencilReference(reference: number): void {
    this.recorder.push({ op: 'setStencilReference', reference });
  }

  beginOcclusionQuery(index: number): void {
    this.recorder.push({ op: 'beginOcclusionQuery', index });
  }

  endOcclusionQuery(): void {
    this.recorder.push({ op: 'endOcclusionQuery' });
  }

  executeBundles(bundles: Iterable<GPURenderBundle>): void {
    const list: GPURenderBundle[] = Array.from(bundles);
    // WebGPU resets pass state even for an empty list; wgpu resets it per executed
    // bundle, so an empty list executes one empty bundle of the pass layout.
    if (list.length === 0) {
      list.push(
        new NativeRenderBundleEncoder(
          this.recorder.device,
          this.layout,
        ).finish() as unknown as GPURenderBundle,
      );
    }
    this.recorder.push({ op: 'executeBundles', ids: list.map(idOf) }, ...list);
  }

  end(): void {
    this.recorder.push({ op: 'end' });
  }
}

class NativeComputePassEncoder extends ProgrammableCommands {
  setPipeline(pipeline: GPUComputePipeline): void {
    this.recorder.push({ op: 'setPipeline', id: idOf(pipeline) }, pipeline);
  }

  dispatchWorkgroups(x: number, y = 1, z = 1): void {
    this.recorder.push({ op: 'dispatch', x, y, z });
  }

  dispatchWorkgroupsIndirect(buffer: GPUBuffer, offset: number): void {
    this.recorder.push({ op: 'dispatchIndirect', id: idOf(buffer), offset }, buffer);
  }

  end(): void {
    this.recorder.push({ op: 'end' });
  }
}

function timestampWrites(writes: GPURenderPassTimestampWrites | undefined) {
  return writes === undefined
    ? undefined
    : {
        querySet: idOf(writes.querySet),
        beginningOfPassWriteIndex: writes.beginningOfPassWriteIndex,
        endOfPassWriteIndex: writes.endOfPassWriteIndex,
      };
}

function texelCopyTexture(info: GPUTexelCopyTextureInfo) {
  return {
    texture: idOf(info.texture),
    mipLevel: info.mipLevel ?? 0,
    origin: textureCopyOrigin(info.origin),
    aspect: info.aspect,
  };
}

function texelCopyBuffer(info: GPUTexelCopyBufferInfo) {
  return {
    buffer: idOf(info.buffer),
    offset: info.offset ?? 0,
    bytesPerRow: info.bytesPerRow,
    rowsPerImage: info.rowsPerImage,
  };
}

/** Raw build entries of the Ray Query extension (see rhi-webgpu `RawBlasBuildEntry`). */
interface BlasBuild {
  readonly blas: NativeAccelerationStructure;
  readonly geometries: readonly {
    readonly vertexBuffer: GPUBuffer;
    readonly firstVertex?: number | undefined;
    readonly vertexStride: number;
    readonly index?:
      | { readonly buffer: GPUBuffer; readonly firstIndex?: number | undefined }
      | undefined;
  }[];
}

interface TlasBuild {
  readonly tlas: NativeAccelerationStructure;
  readonly instances: readonly {
    readonly blas: NativeAccelerationStructure;
    readonly transform: ArrayLike<number>;
    readonly customIndex: number;
    readonly mask: number;
  }[];
}

export class NativeCommandEncoder extends EncoderCommands {
  constructor(device: NativeGPUDevice, label: string | undefined) {
    super(new Recorder(device));
    this.label = label ?? '';
  }

  beginRenderPass(descriptor: GPURenderPassDescriptor): NativeRenderPassEncoder {
    const attachments = Array.from(descriptor.colorAttachments);
    const depth = descriptor.depthStencilAttachment;
    this.recorder.push(
      {
        op: 'beginRenderPass',
        label: descriptor.label,
        colorAttachments: attachments.map((attachment) =>
          attachment === null || attachment === undefined
            ? null
            : {
                view: idOf(attachment.view),
                depthSlice: attachment.depthSlice,
                resolveTarget:
                  attachment.resolveTarget === undefined
                    ? undefined
                    : idOf(attachment.resolveTarget),
                clearValue:
                  attachment.clearValue === undefined ? undefined : color(attachment.clearValue),
                loadOp: attachment.loadOp,
                storeOp: attachment.storeOp,
              },
        ),
        depthStencilAttachment:
          depth === undefined || depth === null
            ? undefined
            : {
                view: idOf(depth.view),
                depthClearValue: depth.depthClearValue,
                depthLoadOp: depth.depthLoadOp,
                depthStoreOp: depth.depthStoreOp,
                depthReadOnly: depth.depthReadOnly ?? false,
                stencilClearValue: depth.stencilClearValue ?? 0,
                stencilLoadOp: depth.stencilLoadOp,
                stencilStoreOp: depth.stencilStoreOp,
                stencilReadOnly: depth.stencilReadOnly ?? false,
              },
        occlusionQuerySet:
          descriptor.occlusionQuerySet === undefined
            ? undefined
            : idOf(descriptor.occlusionQuerySet),
        timestampWrites: timestampWrites(descriptor.timestampWrites),
      },
      ...attachments.flatMap((a) => (a ? [a.view, a.resolveTarget] : [])),
      depth?.view,
      descriptor.occlusionQuerySet,
      descriptor.timestampWrites?.querySet,
    );
    const sample = attachments.find((a) => a !== null && a !== undefined)?.view ?? depth?.view;
    return new NativeRenderPassEncoder(this.recorder, {
      colorFormats: attachments.map((a) =>
        a === null || a === undefined ? null : attachmentOf(a.view).format,
      ),
      ...(depth === undefined || depth === null
        ? {}
        : { depthStencilFormat: attachmentOf(depth.view).format }),
      sampleCount: sample === undefined ? 1 : attachmentOf(sample).sampleCount,
      depthReadOnly: depth?.depthReadOnly ?? false,
      stencilReadOnly: depth?.stencilReadOnly ?? false,
    });
  }

  beginComputePass(descriptor: GPUComputePassDescriptor = {}): NativeComputePassEncoder {
    this.recorder.push(
      {
        op: 'beginComputePass',
        label: descriptor.label,
        timestampWrites: timestampWrites(descriptor.timestampWrites),
      },
      descriptor.timestampWrites?.querySet,
    );
    return new NativeComputePassEncoder(this.recorder);
  }

  copyBufferToBuffer(
    source: GPUBuffer,
    a: number | GPUBuffer,
    b?: GPUBuffer | number,
    c?: number,
    d?: number,
  ): void {
    // (src, srcOffset, dst, dstOffset, size?) or (src, dst, size?)
    const [sourceOffset, destination, destinationOffset, size] =
      typeof a === 'number' ? [a, b as GPUBuffer, c ?? 0, d] : [0, a, 0, b as number | undefined];
    this.recorder.push(
      {
        op: 'copyBufferToBuffer',
        source: idOf(source),
        sourceOffset,
        destination: idOf(destination),
        destinationOffset,
        size,
      },
      source,
      destination,
    );
  }

  copyBufferToTexture(
    source: GPUTexelCopyBufferInfo,
    destination: GPUTexelCopyTextureInfo,
    size: GPUExtent3D,
  ): void {
    this.recorder.push(
      {
        op: 'copyBufferToTexture',
        source: texelCopyBuffer(source),
        destination: texelCopyTexture(destination),
        size: extent(size),
      },
      source.buffer,
      destination.texture,
    );
  }

  copyTextureToBuffer(
    source: GPUTexelCopyTextureInfo,
    destination: GPUTexelCopyBufferInfo,
    size: GPUExtent3D,
  ): void {
    this.recorder.push(
      {
        op: 'copyTextureToBuffer',
        source: texelCopyTexture(source),
        destination: texelCopyBuffer(destination),
        size: extent(size),
      },
      source.texture,
      destination.buffer,
    );
  }

  copyTextureToTexture(
    source: GPUTexelCopyTextureInfo,
    destination: GPUTexelCopyTextureInfo,
    size: GPUExtent3D,
  ): void {
    this.recorder.push(
      {
        op: 'copyTextureToTexture',
        source: texelCopyTexture(source),
        destination: texelCopyTexture(destination),
        size: extent(size),
      },
      source.texture,
      destination.texture,
    );
  }

  clearBuffer(buffer: GPUBuffer, offset = 0, size?: number): void {
    this.recorder.push({ op: 'clearBuffer', id: idOf(buffer), offset, size }, buffer);
  }

  resolveQuerySet(
    querySet: GPUQuerySet,
    firstQuery: number,
    queryCount: number,
    destination: GPUBuffer,
    destinationOffset: number,
  ): void {
    this.recorder.push(
      {
        op: 'resolveQuerySet',
        querySet: idOf(querySet),
        firstQuery,
        queryCount,
        destination: idOf(destination),
        destinationOffset,
      },
      querySet,
      destination,
    );
  }

  /** Ray Query extension: BLAS builds precede TLAS builds within one call. */
  buildAccelerationStructures(blas: readonly BlasBuild[], tlas: readonly TlasBuild[]): void {
    const useBinary = typeof this.recorder.device.native.finishEncoderWithTlas === 'function';
    this.recorder.push(
      {
        op: 'buildAccelerationStructures',
        blas: blas.map((entry) => ({
          blas: entry.blas.nativeId,
          geometries: entry.geometries.map((geometry) => ({
            vertexBuffer: idOf(geometry.vertexBuffer),
            firstVertex: geometry.firstVertex ?? 0,
            vertexStride: geometry.vertexStride,
            indexBuffer: geometry.index === undefined ? undefined : idOf(geometry.index.buffer),
            firstIndex: geometry.index?.firstIndex,
          })),
        })),
        tlas: tlas.map((entry) =>
          useBinary && entry.instances.length > 0
            ? {
                tlas: entry.tlas.nativeId,
                ...this.recorder.appendTlasBinary(entry.instances),
              }
            : {
                tlas: entry.tlas.nativeId,
                instances: entry.instances.map((instance) => ({
                  blas: instance.blas.nativeId,
                  transform: Array.from(instance.transform),
                  customIndex: instance.customIndex,
                  mask: instance.mask,
                })),
              },
        ),
      },
      blas,
      tlas,
    );
  }

  finish(descriptor: GPUCommandBufferDescriptor = {}): NativeGPUObject {
    const { device } = this.recorder;
    if (this.recorder.finished) {
      device.native.reportValidationError('GPUCommandEncoder.finish() called twice');
      device.touch();
      return new NativeGPUObject(device, 0, descriptor.label);
    }
    this.recorder.finished = true;
    const recording = JSON.stringify({
      label: descriptor.label ?? this.label,
      commands: this.recorder.commands,
    });
    const tlasBinary = this.recorder.takeTlasBinary();
    const id =
      tlasBinary !== undefined && typeof device.native.finishEncoderWithTlas === 'function'
        ? device.native.finishEncoderWithTlas(recording, tlasBinary)
        : device.native.finishEncoder(recording);
    device.touch();
    return new NativeGPUObject(device, id, descriptor.label, this.recorder.refs);
  }
}

export class NativeRenderBundleEncoder extends RenderCommands {
  constructor(
    device: NativeGPUDevice,
    private readonly descriptor: GPURenderBundleEncoderDescriptor,
  ) {
    super(new Recorder(device));
    this.label = descriptor.label ?? '';
  }

  finish(descriptor: GPURenderBundleDescriptor = {}): NativeGPUObject {
    const { device } = this.recorder;
    this.recorder.finished = true;
    const id = device.native.finishBundle(
      JSON.stringify({
        label: this.descriptor.label,
        colorFormats: Array.from(this.descriptor.colorFormats),
        depthStencilFormat: this.descriptor.depthStencilFormat,
        sampleCount: this.descriptor.sampleCount ?? 1,
        depthReadOnly: this.descriptor.depthReadOnly ?? false,
        stencilReadOnly: this.descriptor.stencilReadOnly ?? false,
      }),
      JSON.stringify({ label: descriptor.label, commands: this.recorder.commands }),
    );
    device.touch();
    return new NativeGPUObject(device, id, descriptor.label, this.recorder.refs);
  }
}
