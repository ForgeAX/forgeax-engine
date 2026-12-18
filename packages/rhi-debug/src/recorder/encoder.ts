// @forgeax/engine-rhi-debug/src/recorder/encoder -- command encoder proxy owner.

/// <reference types="@webgpu/types" />

import type {
  GPUBlasBuildEntry,
  GPUTlasBuildEntry,
  RecordableGPUCommandEncoder,
} from '../ray-query';
import type { HandleId, RecordedBlasBuild, RecordedTlasBuild } from '../types';
import type { RecorderInternal } from './core';
import {
  allocHandleId,
  getHandleId,
  invalidateTinyTextureShadow,
  pushEvent,
  shouldRecord,
} from './core';
import { createComputePassProxy, createRenderPassProxy } from './pass';

function recordedBuilds(
  s: RecorderInternal,
  blas: readonly GPUBlasBuildEntry[],
  tlas: readonly GPUTlasBuildEntry[],
): { readonly blas: RecordedBlasBuild[]; readonly tlas: RecordedTlasBuild[] } {
  return {
    blas: blas.map((entry) => ({
      blasHandleId: getHandleId(s, entry.blas, 'blas'),
      geometries: entry.geometries.map((geometry) => ({
        vertexBufferHandleId: getHandleId(s, geometry.vertexBuffer, 'buffer'),
        vertexStride: geometry.vertexStride,
        ...(geometry.firstVertex === undefined ? {} : { firstVertex: geometry.firstVertex }),
        ...(geometry.index === undefined
          ? {}
          : {
              index: {
                bufferHandleId: getHandleId(s, geometry.index.buffer, 'buffer'),
                ...(geometry.index.firstIndex === undefined
                  ? {}
                  : { firstIndex: geometry.index.firstIndex }),
              },
            }),
      })),
    })),
    tlas: tlas.map((entry) => ({
      tlasHandleId: getHandleId(s, entry.tlas, 'tlas'),
      instances: entry.instances.map((instance) => ({
        blasHandleId: getHandleId(s, instance.blas, 'blas'),
        transform: Array.from(instance.transform),
        customIndex: instance.customIndex,
        mask: instance.mask,
      })),
    })),
  };
}

/**
 * An encoder created between captures stays unrecorded. Observe only writes
 * that change retained replay state: BLAS/TLAS builds.
 */
export function observeIdleResourceMutations(
  s: RecorderInternal,
  realEnc: RecordableGPUCommandEncoder,
): RecordableGPUCommandEncoder {
  if (typeof realEnc.buildAccelerationStructures !== 'function') return realEnc;
  const originalBuild = realEnc.buildAccelerationStructures.bind(realEnc);
  Object.defineProperty(realEnc, 'buildAccelerationStructures', {
    configurable: true,
    writable: true,
    value(blas: readonly GPUBlasBuildEntry[], tlas: readonly GPUTlasBuildEntry[]) {
      originalBuild(blas, tlas);
      flushDeferredAccelerationStructureBuilds(s);
      recordBootstrapBuilds(s, recordedBuilds(s, blas, tlas));
    },
  });
  return realEnc;
}

export function flushDeferredAccelerationStructureBuilds(s: RecorderInternal): void {
  for (const builds of s.deferredAccelerationStructureBuilds) recordBootstrapBuilds(s, builds);
  s.deferredAccelerationStructureBuilds = [];
}

function recordBootstrapBuilds(
  s: RecorderInternal,
  builds: RecorderInternal['deferredAccelerationStructureBuilds'][number],
): void {
  for (const { blasHandleId, geometries } of builds.blas) {
    const create = s.bootstrapCreates.get(blasHandleId);
    if (create?.kind === 'createBlas') {
      s.bootstrapCreates.set(blasHandleId, { ...create, build: { geometries } });
    }
  }
  for (const { tlasHandleId, instances } of builds.tlas) {
    const create = s.bootstrapCreates.get(tlasHandleId);
    if (create?.kind === 'createTlas') {
      s.bootstrapCreates.set(tlasHandleId, { ...create, build: { instances } });
    }
  }
}

export function createCommandEncoderProxy(
  s: RecorderInternal,
  realEnc: RecordableGPUCommandEncoder,
  cmdHId: HandleId,
): RecordableGPUCommandEncoder {
  const proxy: Record<string, unknown> = {
    __brand: 'GPUCommandEncoder' as const,
    get label() {
      return realEnc.label ?? '';
    },
    set label(value: string) {
      realEnc.label = value;
    },
    ...(typeof realEnc.buildAccelerationStructures === 'function'
      ? {
          buildAccelerationStructures(
            blas: readonly GPUBlasBuildEntry[],
            tlas: readonly GPUTlasBuildEntry[],
          ) {
            realEnc.buildAccelerationStructures?.(blas, tlas);
            const builds = recordedBuilds(s, blas, tlas);
            s.deferredAccelerationStructureBuilds.push(builds);
            pushEvent(s, { kind: 'buildAccelerationStructures', cmdHandleId: cmdHId, ...builds });
          },
        }
      : {}),
    beginRenderPass(desc: GPURenderPassDescriptor) {
      const realPass = realEnc.beginRenderPass(desc);
      const passHId = allocHandleId('renderPass');
      const colorAttachmentViewHandleIds: (HandleId | undefined)[] = [];
      const colorAttachmentResolveTargetHandleIds: (HandleId | undefined)[] = [];
      const resolveViewHandleId = (
        view: GPUTexture | GPUTextureView | undefined | null,
      ): HandleId | undefined => {
        if (view === undefined || view === null) return undefined;
        return (
          s.handleMap.get(view)?.handleId ??
          (shouldRecord(s) ? s.ensureSwapchainViewHandle(view) : undefined)
        );
      };
      for (const att of desc.colorAttachments) {
        if (att === null || att === undefined) {
          colorAttachmentViewHandleIds.push(undefined);
          colorAttachmentResolveTargetHandleIds.push(undefined);
        } else {
          colorAttachmentViewHandleIds.push(resolveViewHandleId(att.view));
          colorAttachmentResolveTargetHandleIds.push(resolveViewHandleId(att.resolveTarget));
        }
      }
      const depthStencilViewHandleId = resolveViewHandleId(desc.depthStencilAttachment?.view);
      pushEvent(s, {
        kind: 'beginRenderPass',
        cmdHandleId: cmdHId,
        passHandleId: passHId,
        timestampQuerySetHandleId:
          desc.timestampWrites === undefined
            ? undefined
            : getHandleId(s, desc.timestampWrites.querySet, 'querySet'),
        desc: {
          ...(desc.label === undefined ? {} : { label: desc.label }),
          colorAttachments: Array.from(desc.colorAttachments).map((attachment) => {
            if (attachment === null || attachment === undefined) return attachment;
            const { view: _view, resolveTarget: _resolveTarget, ...recorded } = attachment;
            return recorded;
          }),
          ...(desc.depthStencilAttachment === undefined
            ? {}
            : { depthStencilAttachment: recordDepthAttachment(desc.depthStencilAttachment) }),
          ...(desc.timestampWrites === undefined
            ? {}
            : { timestampWrites: recordTimestampWrites(desc.timestampWrites) }),
          ...(desc.maxDrawCount === undefined ? {} : { maxDrawCount: desc.maxDrawCount }),
        },
        colorAttachmentViewHandleIds,
        colorAttachmentResolveTargetHandleIds,
        depthStencilViewHandleId,
        ...(desc.occlusionQuerySet === undefined
          ? {}
          : { occlusionQuerySetHandleId: getHandleId(s, desc.occlusionQuerySet, 'querySet') }),
      });
      return createRenderPassProxy(s, realPass, passHId);
    },
    beginComputePass(desc?: GPUComputePassDescriptor) {
      const realPass = realEnc.beginComputePass(desc);
      const passHId = emitBeginComputePass(s, cmdHId, desc);
      return createComputePassProxy(s, realPass, passHId);
    },
    copyBufferToBuffer(...args: unknown[]) {
      const fiveArg = typeof args[1] === 'number';
      const source = args[0] as GPUBuffer;
      const destination = (fiveArg ? args[2] : args[1]) as GPUBuffer;
      const sourceId = getHandleId(s, source, 'buffer');
      const destinationId = getHandleId(s, destination, 'buffer');
      const sourceOffset = fiveArg ? (args[1] as number) : 0;
      const destinationOffset = fiveArg ? (args[3] as number) : 0;
      const declaredSize = s.descriptorTable.get(sourceId)?.size ?? source.size;
      const rawSize = (fiveArg ? args[4] : args[2]) as number | undefined;
      const size =
        rawSize ?? (typeof declaredSize === 'number' ? declaredSize - sourceOffset : undefined);
      if (size === undefined) {
        throw new TypeError(
          'copyBufferToBuffer requires a recorded source buffer size when size is omitted',
        );
      }
      pushEvent(s, {
        kind: 'copyBufferToBuffer',
        cmdHandleId: cmdHId,
        sourceHandleId: sourceId,
        sourceOffset,
        destinationHandleId: destinationId,
        destinationOffset,
        size,
      });
      if (fiveArg) {
        realEnc.copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size);
      } else {
        (realEnc.copyBufferToBuffer as (src: GPUBuffer, dst: GPUBuffer, sz?: number) => void)(
          source,
          destination,
          size,
        );
      }
    },
    copyBufferToTexture(
      source: GPUTexelCopyBufferInfo,
      destination: GPUTexelCopyTextureInfo,
      copySize: GPUExtent3DStrict,
    ) {
      pushEvent(s, {
        kind: 'copyBufferToTexture',
        cmdHandleId: cmdHId,
        source: recordTexelBuffer(s, source),
        destination: recordTexelTexture(s, destination),
        copySize,
      });
      realEnc.copyBufferToTexture(source, destination, copySize);
      invalidateTinyTextureShadow(s, destination.texture);
    },
    copyTextureToBuffer(
      source: GPUTexelCopyTextureInfo,
      destination: GPUTexelCopyBufferInfo,
      copySize: GPUExtent3DStrict,
    ) {
      pushEvent(s, {
        kind: 'copyTextureToBuffer',
        cmdHandleId: cmdHId,
        source: recordTexelTexture(s, source),
        destination: recordTexelBuffer(s, destination),
        copySize,
      });
      realEnc.copyTextureToBuffer(source, destination, copySize);
    },
    copyTextureToTexture(
      source: GPUTexelCopyTextureInfo,
      destination: GPUTexelCopyTextureInfo,
      copySize: GPUExtent3DStrict,
    ) {
      pushEvent(s, {
        kind: 'copyTextureToTexture',
        cmdHandleId: cmdHId,
        source: recordTexelTexture(s, source),
        destination: recordTexelTexture(s, destination),
        copySize,
      });
      realEnc.copyTextureToTexture(source, destination, copySize);
      invalidateTinyTextureShadow(s, destination.texture);
    },
    clearBuffer(buffer: GPUBuffer, offset?: GPUSize64, size?: GPUSize64) {
      const bufId = getHandleId(s, buffer, 'buffer');
      pushEvent(s, {
        kind: 'clearBuffer',
        cmdHandleId: cmdHId,
        handleId: bufId,
        offset,
        size,
      });
      realEnc.clearBuffer(buffer, offset, size);
    },
    resolveQuerySet(
      querySet: GPUQuerySet,
      firstQuery: GPUSize32,
      queryCount: GPUSize32,
      destination: GPUBuffer,
      destinationOffset: GPUSize64,
    ) {
      realEnc.resolveQuerySet(querySet, firstQuery, queryCount, destination, destinationOffset);
      pushEvent(s, {
        kind: 'resolveQuerySet',
        cmdHandleId: cmdHId,
        querySetHandleId: getHandleId(s, querySet, 'querySet'),
        firstQuery,
        queryCount,
        destinationHandleId: getHandleId(s, destination, 'buffer'),
        destinationOffset,
      });
    },
    pushDebugGroup(groupLabel: string) {
      pushEvent(s, { kind: 'pushDebugGroup', cmdHandleId: cmdHId, groupLabel });
      realEnc.pushDebugGroup(groupLabel);
    },
    popDebugGroup() {
      pushEvent(s, { kind: 'popDebugGroup', cmdHandleId: cmdHId });
      realEnc.popDebugGroup();
    },
    insertDebugMarker(markerLabel: string) {
      pushEvent(s, { kind: 'insertDebugMarker', cmdHandleId: cmdHId, markerLabel });
      realEnc.insertDebugMarker(markerLabel);
    },
    finish(descriptor?: GPUCommandBufferDescriptor) {
      const cmdBuffer = realEnc.finish(descriptor);
      pushEvent(s, { kind: 'finish', cmdHandleId: cmdHId });
      s.handleMap.set(cmdBuffer, { handleId: cmdHId, kind: 'commandBuffer' });
      return cmdBuffer;
    },
  };
  return proxy as unknown as RecordableGPUCommandEncoder;
}

function emitBeginComputePass(
  s: RecorderInternal,
  cmdHId: HandleId,
  desc?: GPUComputePassDescriptor,
): HandleId {
  const passHId = allocHandleId('computePass');
  pushEvent(s, {
    kind: 'beginComputePass',
    cmdHandleId: cmdHId,
    passHandleId: passHId,
    timestampQuerySetHandleId:
      desc?.timestampWrites === undefined
        ? undefined
        : getHandleId(s, desc.timestampWrites.querySet, 'querySet'),
    desc:
      desc === undefined
        ? undefined
        : {
            ...(desc.label === undefined ? {} : { label: desc.label }),
            timestampWrites: recordTimestampWrites(desc.timestampWrites),
          },
  });
  return passHId;
}

function recordTexelTexture(
  s: RecorderInternal,
  info: GPUTexelCopyTextureInfo,
): Omit<GPUTexelCopyTextureInfo, 'texture'> & { readonly textureHandleId: HandleId } {
  return {
    textureHandleId: getHandleId(s, info.texture, 'texture'),
    ...(info.mipLevel === undefined ? {} : { mipLevel: info.mipLevel }),
    ...(info.origin === undefined ? {} : { origin: info.origin }),
    ...(info.aspect === undefined ? {} : { aspect: info.aspect }),
  };
}

function recordTexelBuffer(s: RecorderInternal, info: GPUTexelCopyBufferInfo) {
  return {
    bufferHandleId: getHandleId(s, info.buffer, 'buffer'),
    ...(info.offset === undefined ? {} : { offset: info.offset }),
    ...(info.bytesPerRow === undefined ? {} : { bytesPerRow: info.bytesPerRow }),
    ...(info.rowsPerImage === undefined ? {} : { rowsPerImage: info.rowsPerImage }),
  };
}

function recordDepthAttachment(attachment: GPURenderPassDepthStencilAttachment) {
  const { view: _view, ...recorded } = attachment;
  return recorded;
}

function recordTimestampWrites(
  writes: GPURenderPassTimestampWrites | GPUComputePassTimestampWrites | undefined,
) {
  return writes === undefined
    ? undefined
    : {
        ...(writes.beginningOfPassWriteIndex === undefined
          ? {}
          : { beginningOfPassWriteIndex: writes.beginningOfPassWriteIndex }),
        ...(writes.endOfPassWriteIndex === undefined
          ? {}
          : { endOfPassWriteIndex: writes.endOfPassWriteIndex }),
      };
}
