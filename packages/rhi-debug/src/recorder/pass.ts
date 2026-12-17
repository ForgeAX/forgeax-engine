// @forgeax/engine-rhi-debug/src/recorder/pass -- render/compute pass proxy owners.

/// <reference types="@webgpu/types" />

import type { HandleId, RhiCallEvent } from '../types';
import type { RecorderInternal } from './core';
import { getHandleId, pushEvent, shouldRecord } from './core';

const bundleCommands = new WeakMap<
  GPURenderBundle,
  {
    readonly owner: RecorderInternal;
    readonly events: readonly RhiCallEvent[];
    readonly resources: readonly object[];
  }
>();

type RenderCommandsTarget = GPURenderPassEncoder | GPURenderBundleEncoder;

function extractDynamicOffsets(rest: readonly unknown[]): readonly number[] | undefined {
  if (rest[0] instanceof Uint32Array) {
    const start = (rest[1] as number | undefined) ?? 0;
    const length = (rest[2] as number | undefined) ?? rest[0].length - start;
    return Array.from(rest[0].subarray(start, start + length));
  }
  const offsets = rest[0] as Iterable<number> | undefined;
  return offsets === undefined ? undefined : Array.from(offsets);
}

function forwardSetBindGroup(
  target: { setBindGroup: (...args: never[]) => void },
  index: GPUIndex32,
  bindGroup: GPUBindGroup | null,
  rest: readonly unknown[],
): void {
  if (rest[0] instanceof Uint32Array) {
    (target.setBindGroup as (...args: unknown[]) => void)(index, bindGroup, ...rest);
  } else if (rest[0] !== undefined) {
    (target.setBindGroup as (...args: unknown[]) => void)(index, bindGroup, rest[0]);
  } else {
    (target.setBindGroup as (...args: unknown[]) => void)(index, bindGroup);
  }
}

function createRenderCommandsMethods(
  s: RecorderInternal,
  realPass: RenderCommandsTarget,
  passHId: HandleId,
  emit: (event: RhiCallEvent) => void = (event) => pushEvent(s, event),
  resources?: object[],
) {
  const resourceId = (resource: object, kind: string) => {
    resources?.push(resource);
    return getHandleId(s, resource, kind);
  };
  return {
    setPipeline(pipeline: GPURenderPipeline) {
      const pid = resourceId(pipeline, 'renderPipeline');
      emit({ kind: 'setPipeline', passHandleId: passHId, pipelineHandleId: pid });
      realPass.setPipeline(pipeline);
    },
    setVertexBuffer(
      slot: GPUIndex32,
      buffer: GPUBuffer | null,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) {
      if (buffer !== null) {
        const bid = resourceId(buffer, 'buffer');
        emit({
          kind: 'setVertexBuffer',
          passHandleId: passHId,
          slot,
          bufferHandleId: bid,
          offset,
          size,
        });
      }
      realPass.setVertexBuffer(slot, buffer, offset, size);
    },
    setIndexBuffer(
      buffer: GPUBuffer,
      format: GPUIndexFormat,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) {
      const bid = resourceId(buffer, 'buffer');
      emit({
        kind: 'setIndexBuffer',
        passHandleId: passHId,
        bufferHandleId: bid,
        format,
        offset,
        size,
      });
      realPass.setIndexBuffer(buffer, format, offset, size);
    },
    setBindGroup(index: GPUIndex32, bindGroup: GPUBindGroup | null, ...rest: unknown[]) {
      if (bindGroup !== null) {
        const bgid = resourceId(bindGroup, 'bindGroup');
        emit({
          kind: 'setBindGroup',
          passHandleId: passHId,
          index,
          bindGroupHandleId: bgid,
          dynamicOffsets: extractDynamicOffsets(rest),
        });
      }
      forwardSetBindGroup(
        realPass as unknown as { setBindGroup: (...args: never[]) => void },
        index,
        bindGroup,
        rest,
      );
    },
    draw(
      vertexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstVertex?: GPUSize32,
      firstInstance?: GPUSize32,
    ) {
      emit({
        kind: 'draw',
        passHandleId: passHId,
        vertexCount,
        instanceCount: instanceCount ?? 1,
        firstVertex: firstVertex ?? 0,
        firstInstance: firstInstance ?? 0,
      });
      realPass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
    },
    drawIndexed(
      indexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstIndex?: GPUSize32,
      baseVertex?: GPUSignedOffset32,
      firstInstance?: GPUSize32,
    ) {
      emit({
        kind: 'drawIndexed',
        passHandleId: passHId,
        indexCount,
        instanceCount: instanceCount ?? 1,
        firstIndex: firstIndex ?? 0,
        baseVertex: baseVertex ?? 0,
        firstInstance: firstInstance ?? 0,
      });
      realPass.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
    },
    drawIndirect(indirectBuffer: GPUBuffer, indirectOffset: GPUSize64) {
      const ibId = resourceId(indirectBuffer, 'buffer');
      emit({
        kind: 'drawIndirect',
        passHandleId: passHId,
        indirectBufferHandleId: ibId,
        indirectOffset,
      });
      realPass.drawIndirect(indirectBuffer, indirectOffset);
    },
    drawIndexedIndirect(indirectBuffer: GPUBuffer, indirectOffset: GPUSize64) {
      const ibId = resourceId(indirectBuffer, 'buffer');
      emit({
        kind: 'drawIndexedIndirect',
        passHandleId: passHId,
        indirectBufferHandleId: ibId,
        indirectOffset,
      });
      realPass.drawIndexedIndirect(indirectBuffer, indirectOffset);
    },
    pushDebugGroup(groupLabel: string) {
      emit({ kind: 'passPushDebugGroup', passHandleId: passHId, groupLabel });
      realPass.pushDebugGroup(groupLabel);
    },
    popDebugGroup() {
      emit({ kind: 'passPopDebugGroup', passHandleId: passHId });
      realPass.popDebugGroup();
    },
    insertDebugMarker(markerLabel: string) {
      emit({ kind: 'passInsertDebugMarker', passHandleId: passHId, markerLabel });
      realPass.insertDebugMarker(markerLabel);
    },
  };
}

export function createRenderBundleProxy(
  s: RecorderInternal,
  real: GPURenderBundleEncoder,
): GPURenderBundleEncoder {
  const events: RhiCallEvent[] = [];
  const resources: object[] = [];
  const proxy = {
    __brand: 'GPURenderBundleEncoder' as const,
    get label() {
      return real.label ?? '';
    },
    set label(value: string) {
      real.label = value;
    },
    ...createRenderCommandsMethods(
      s,
      real,
      '' as HandleId,
      (event) => events.push(event),
      resources,
    ),
    finish(desc?: GPURenderBundleDescriptor) {
      const bundle = real.finish(desc);
      bundleCommands.set(bundle, {
        owner: s,
        events: events.slice(),
        resources: resources.slice(),
      });
      return bundle;
    },
  };
  return proxy as unknown as GPURenderBundleEncoder;
}

export function createRenderPassProxy(
  s: RecorderInternal,
  realPass: GPURenderPassEncoder,
  passHId: HandleId,
): GPURenderPassEncoder {
  const proxy = {
    __brand: 'GPURenderPassEncoder' as const,
    get label() {
      return realPass.label ?? '';
    },
    set label(value: string) {
      realPass.label = value;
    },
    ...createRenderCommandsMethods(s, realPass, passHId),
    setViewport(x: number, y: number, w: number, h: number, minDepth: number, maxDepth: number) {
      pushEvent(s, {
        kind: 'setViewport',
        passHandleId: passHId,
        x,
        y,
        w,
        h,
        minDepth: minDepth ?? 0,
        maxDepth: maxDepth ?? 1,
      });
      realPass.setViewport(x, y, w, h, minDepth, maxDepth);
    },
    setScissorRect(
      x: GPUIntegerCoordinate,
      y: GPUIntegerCoordinate,
      w: GPUIntegerCoordinate,
      h: GPUIntegerCoordinate,
    ) {
      pushEvent(s, { kind: 'setScissorRect', passHandleId: passHId, x, y, w, h });
      realPass.setScissorRect(x, y, w, h);
    },
    setBlendConstant(color: GPUColor) {
      pushEvent(s, { kind: 'setBlendConstant', passHandleId: passHId, color });
      realPass.setBlendConstant(color);
    },
    setStencilReference(reference: GPUStencilValue) {
      pushEvent(s, { kind: 'setStencilReference', passHandleId: passHId, reference });
      realPass.setStencilReference(reference);
    },
    executeBundles(bundles: Iterable<GPURenderBundle>) {
      const handles = Array.from(bundles);
      const recordings: Array<readonly RhiCallEvent[]> = [];
      for (const handle of handles) {
        const recording = bundleCommands.get(handle);
        if (recording?.owner !== s) {
          throw new Error(
            'executeBundles requires a GPURenderBundle created through this recording device',
          );
        }
        recordings.push(recording.events);
      }
      realPass.executeBundles(handles);
      if (!shouldRecord(s)) return;
      for (const recording of recordings) {
        pushEvent(s, { kind: 'resetRenderState', passHandleId: passHId });
        for (const event of recording) {
          if ('passHandleId' in event) pushEvent(s, { ...event, passHandleId: passHId });
        }
      }
      pushEvent(s, { kind: 'resetRenderState', passHandleId: passHId });
    },
    beginOcclusionQuery(queryIndex: GPUSize32) {
      realPass.beginOcclusionQuery(queryIndex);
      pushEvent(s, { kind: 'beginOcclusionQuery', passHandleId: passHId, queryIndex });
    },
    endOcclusionQuery() {
      realPass.endOcclusionQuery();
      pushEvent(s, { kind: 'endOcclusionQuery', passHandleId: passHId });
    },
    end() {
      pushEvent(s, { kind: 'endRenderPass', passHandleId: passHId });
      realPass.end();
    },
  };
  return proxy as unknown as GPURenderPassEncoder;
}

export function createComputePassProxy(
  s: RecorderInternal,
  realPass: GPUComputePassEncoder,
  passHId: HandleId,
): GPUComputePassEncoder {
  const proxy = {
    __brand: 'GPUComputePassEncoder' as const,
    get label() {
      return realPass.label ?? '';
    },
    set label(value: string) {
      realPass.label = value;
    },
    setPipeline(pipeline: GPUComputePipeline) {
      const pid = getHandleId(s, pipeline, 'computePipeline');
      pushEvent(s, { kind: 'setComputePipeline', passHandleId: passHId, pipelineHandleId: pid });
      realPass.setPipeline(pipeline);
    },
    setBindGroup(index: GPUIndex32, bindGroup: GPUBindGroup | null, ...rest: unknown[]) {
      if (bindGroup !== null) {
        const bgid = getHandleId(s, bindGroup, 'bindGroup');
        pushEvent(s, {
          kind: 'setBindGroup',
          passHandleId: passHId,
          index,
          bindGroupHandleId: bgid,
          dynamicOffsets: extractDynamicOffsets(rest),
        });
      }
      forwardSetBindGroup(
        realPass as unknown as { setBindGroup: (...args: never[]) => void },
        index,
        bindGroup,
        rest,
      );
    },
    dispatchWorkgroups(x: GPUSize32, y?: GPUSize32, z?: GPUSize32) {
      pushEvent(s, {
        kind: 'dispatchWorkgroups',
        passHandleId: passHId,
        x,
        y: y ?? 1,
        z: z ?? 1,
      });
      realPass.dispatchWorkgroups(x, y, z);
    },
    dispatchWorkgroupsIndirect(indirectBuffer: GPUBuffer, indirectOffset: GPUSize64) {
      const bufferHandleId = getHandleId(s, indirectBuffer, 'buffer');
      pushEvent(s, {
        kind: 'dispatchWorkgroupsIndirect',
        passHandleId: passHId,
        indirectBufferHandleId: bufferHandleId,
        indirectOffset,
      });
      realPass.dispatchWorkgroupsIndirect(indirectBuffer, indirectOffset);
    },
    pushDebugGroup(groupLabel: string) {
      realPass.pushDebugGroup?.(groupLabel);
    },
    popDebugGroup() {
      realPass.popDebugGroup?.();
    },
    insertDebugMarker(markerLabel: string) {
      realPass.insertDebugMarker?.(markerLabel);
    },
    end() {
      pushEvent(s, { kind: 'endComputePass', passHandleId: passHId });
      realPass.end();
    },
  };
  return proxy as unknown as GPUComputePassEncoder;
}
