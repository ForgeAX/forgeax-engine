/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import type { RhiDebugError } from '../errors';
import { projectWebGpuDescriptor } from '../internal/webgpu-dictionaries';
import type { RhiCallEvent, Tape } from '../protocol/types';
import type {
  GPUBlasBuildEntry,
  GPUTlasBuildEntry,
  RecordableGPUCommandEncoder,
  RecordableGPUDevice,
} from '../ray-query';
import type { RecordedBlasBuild, RecordedTlasBuild } from '../types';
import {
  blob,
  clearBuffer,
  commandEncoderCall,
  endPass,
  eventFailure,
  eventRecord,
  finish,
  missingResource,
  passCall,
  type ReplayShaderCompiler,
  seedInitialData,
  unsupportedEvent,
  voidPassCall,
} from './execute-support';
import {
  destroyReplayResource,
  type ReplayResource,
  type ReplayResourceValues,
  type ResourceTable,
} from './resources';
import { isDepthTextureFormat } from './texture-format';

export { eventFailure } from './execute-support';

export interface ReplayExecutionContext {
  readonly device: RecordableGPUDevice;
  readonly queue: GPUQueue;
  readonly tape: Tape;
  readonly table: ResourceTable;
  readonly createShaderModule: ReplayShaderCompiler;
}

const DESTROY_KINDS = {
  destroyBuffer: 'buffer',
  destroyTexture: 'texture',
  destroyQuerySet: 'query-set',
  destroyBlas: 'blas',
  destroyTlas: 'tlas',
} as const;

function stripUndefined<T extends object>(source: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

function passResourceCall<
  P extends 'render-pass' | 'compute-pass' | 'pass',
  R extends ReplayResource['kind'],
>(
  context: ReplayExecutionContext,
  event: RhiCallEvent,
  eventIndex: number,
  passKind: P,
  resourceId: string,
  resourceKind: R,
  call: (
    pass: ReplayResourceValues[P extends 'pass' ? 'render-pass' | 'compute-pass' : P],
    resource: ReplayResourceValues[R],
  ) => void,
): Result<void, RhiDebugError> {
  return passCall(context, event, eventIndex, passKind, (pass) => {
    const resource = context.table.require(resourceId, resourceKind, eventIndex, event.kind);
    if (!resource.ok) return resource;
    call(pass, resource.value);
    return ok(undefined);
  });
}

function tryCreateResource<K extends ReplayResource['kind']>(
  context: ReplayExecutionContext,
  eventIndex: number,
  event: RhiCallEvent,
  create: () => ReplayResourceValues[K],
  kind: K,
  resourceId?: string,
): Result<void, RhiDebugError> {
  let value: ReplayResourceValues[K];
  try {
    value = create();
  } catch (cause) {
    return eventFailure(eventIndex, event, 'create', cause);
  }
  const id = resourceId ?? ('handleId' in event ? event.handleId : undefined);
  if (id === undefined) {
    return eventFailure(eventIndex, event, 'lookup', 'created resource has no handle id');
  }
  return context.table.set(id, { kind, value } as ReplayResource, eventRecord(event));
}

export async function executeEvent(
  context: ReplayExecutionContext,
  event: RhiCallEvent,
  eventIndex: number,
): Promise<Result<void, RhiDebugError>> {
  try {
    switch (event.kind) {
      case 'frameMark':
        return ok(undefined);
      case 'createBuffer':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () => context.device.createBuffer(projectWebGpuDescriptor('buffer', event.desc)),
          'buffer',
        );
      case 'createTexture':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () =>
            context.device.createTexture(
              projectWebGpuDescriptor('texture', replayTextureDescriptor(event.desc)),
            ),
          'texture',
        );
      case 'createQuerySet':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () => context.device.createQuerySet(projectWebGpuDescriptor('querySet', event.desc)),
          'query-set',
        );
      case 'createBlas':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () => {
            if (typeof context.device.createBlas !== 'function') {
              throw new Error('replay device does not support createBlas');
            }
            return context.device.createBlas(event.desc);
          },
          'blas',
        );
      case 'createTlas':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () => {
            if (typeof context.device.createTlas !== 'function') {
              throw new Error('replay device does not support createTlas');
            }
            return context.device.createTlas(event.desc);
          },
          'tlas',
        );
      case 'createSampler':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () => context.device.createSampler(projectWebGpuDescriptor('sampler', event.desc)),
          'sampler',
        );
      case 'createBindGroupLayout':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () =>
            context.device.createBindGroupLayout(
              projectWebGpuDescriptor('bindGroupLayout', event.desc),
            ),
          'bind-group-layout',
        );
      case 'createCommandEncoder':
        return tryCreateResource(
          context,
          eventIndex,
          event,
          () =>
            context.device.createCommandEncoder(
              projectWebGpuDescriptor('commandEncoder', event.desc),
            ) as RecordableGPUCommandEncoder,
          'command',
          event.cmdHandleId,
        );
      case 'destroyBlas':
      case 'destroyTlas':
      case 'destroyBuffer':
      case 'destroyTexture':
      case 'destroyQuerySet':
        return destroyResource(context, eventIndex, event, DESTROY_KINDS[event.kind]);
      case 'buildAccelerationStructures':
        return buildAccelerationStructures(context, event, eventIndex);
      case 'createTextureView':
        return createTextureView(context, event, eventIndex);
      case 'getBindGroupLayout':
        return getBindGroupLayout(context, event, eventIndex);
      case 'createBindGroup':
        return createBindGroup(context, event, eventIndex);
      case 'createPipelineLayout':
        return createPipelineLayout(context, event, eventIndex);
      case 'createRenderPipeline':
        return createRenderPipeline(context, event, eventIndex);
      case 'createComputePipeline':
        return createComputePipeline(context, event, eventIndex);
      case 'createShaderModule':
        return createShaderModule(context, event, eventIndex);
      case 'writeBuffer':
        return writeBuffer(context, event, eventIndex);
      case 'writeTexture':
        return writeTexture(context, event, eventIndex);
      case 'copyExternalImageToTexture':
        return unsupportedEvent(eventIndex, event, 'external image sources are not self-contained');
      case 'submit':
        return submit(context, event, eventIndex);
      case 'beginRenderPass':
        return beginRenderPass(context, event, eventIndex);
      case 'beginComputePass':
        return beginComputePass(context, event, eventIndex);
      case 'resolveQuerySet':
        return resolveQuerySet(context, event, eventIndex);
      case 'beginOcclusionQuery':
      case 'endOcclusionQuery':
        return voidPassCall(context, event, eventIndex, 'render-pass', (pass) =>
          event.kind === 'beginOcclusionQuery'
            ? pass.beginOcclusionQuery(event.queryIndex)
            : pass.endOcclusionQuery(),
        );
      case 'copyBufferToBuffer':
      case 'copyBufferToTexture':
      case 'copyTextureToBuffer':
      case 'copyTextureToTexture':
        return replayCopy(context, event, eventIndex);
      case 'clearBuffer':
        return clearBuffer(context, event, eventIndex);
      case 'pushDebugGroup':
        return commandEncoderCall(context, event, eventIndex, (e) =>
          e.pushDebugGroup(event.groupLabel),
        );
      case 'popDebugGroup':
        return commandEncoderCall(context, event, eventIndex, (e) => e.popDebugGroup());
      case 'insertDebugMarker':
        return commandEncoderCall(context, event, eventIndex, (e) =>
          e.insertDebugMarker(event.markerLabel),
        );
      case 'finish':
        return finish(context, event, eventIndex);
      case 'setPipeline':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'render-pass',
          event.pipelineHandleId,
          'render-pipeline',
          (pass, pipeline) => pass.setPipeline(pipeline),
        );
      case 'setVertexBuffer':
      case 'setIndexBuffer':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'render-pass',
          event.bufferHandleId,
          'buffer',
          (pass, buffer) =>
            event.kind === 'setVertexBuffer'
              ? pass.setVertexBuffer(event.slot, buffer, event.offset, event.size)
              : pass.setIndexBuffer(buffer, event.format, event.offset, event.size),
        );
      case 'setBindGroup':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'pass',
          event.bindGroupHandleId,
          'bind-group',
          (pass, bg) =>
            event.dynamicOffsets === undefined
              ? pass.setBindGroup(event.index, bg)
              : pass.setBindGroup(event.index, bg, event.dynamicOffsets),
        );
      case 'draw':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.draw(event.vertexCount, event.instanceCount, event.firstVertex, event.firstInstance),
        );
      case 'drawIndexed':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.drawIndexed(
            event.indexCount,
            event.instanceCount,
            event.firstIndex,
            event.baseVertex,
            event.firstInstance,
          ),
        );
      case 'setViewport':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.setViewport(event.x, event.y, event.w, event.h, event.minDepth, event.maxDepth),
        );
      case 'setScissorRect':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.setScissorRect(event.x, event.y, event.w, event.h),
        );
      case 'setStencilReference':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.setStencilReference(event.reference),
        );
      case 'resetRenderState':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) => p.executeBundles([]));
      case 'endRenderPass':
        return endPass(context, event, eventIndex, 'render-pass');
      case 'setBlendConstant':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.setBlendConstant(event.color),
        );
      case 'drawIndirect':
      case 'drawIndexedIndirect':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'render-pass',
          event.indirectBufferHandleId,
          'buffer',
          (pass, buffer) =>
            event.kind === 'drawIndirect'
              ? pass.drawIndirect(buffer, event.indirectOffset)
              : pass.drawIndexedIndirect(buffer, event.indirectOffset),
        );
      case 'passPushDebugGroup':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.pushDebugGroup(event.groupLabel),
        );
      case 'passPopDebugGroup':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) => p.popDebugGroup());
      case 'passInsertDebugMarker':
        return voidPassCall(context, event, eventIndex, 'render-pass', (p) =>
          p.insertDebugMarker(event.markerLabel),
        );
      case 'setComputePipeline':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'compute-pass',
          event.pipelineHandleId,
          'compute-pipeline',
          (pass, pipeline) => pass.setPipeline(pipeline),
        );
      case 'dispatchWorkgroups':
        return voidPassCall(context, event, eventIndex, 'compute-pass', (p) =>
          p.dispatchWorkgroups(event.x, event.y, event.z),
        );
      case 'dispatchWorkgroupsIndirect':
        return passResourceCall(
          context,
          event,
          eventIndex,
          'compute-pass',
          event.indirectBufferHandleId,
          'buffer',
          (pass, buffer) => pass.dispatchWorkgroupsIndirect(buffer, event.indirectOffset),
        );
      case 'endComputePass':
        return endPass(context, event, eventIndex, 'compute-pass');
      case 'initialData':
        return seedInitialData(context, event, eventIndex);
      default:
        return unsupportedEvent(eventIndex, event, 'event kind has no replay executor');
    }
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
}

function replayTextureDescriptor(
  descriptor: Extract<RhiCallEvent, { kind: 'createTexture' }>['desc'],
): Extract<RhiCallEvent, { kind: 'createTexture' }>['desc'] {
  if (!isDepthTextureFormat(descriptor.format)) return descriptor;
  return { ...descriptor, usage: (descriptor.usage ?? 0) | 0x04 };
}

function destroyResource(
  context: ReplayExecutionContext,
  eventIndex: number,
  event: Extract<
    RhiCallEvent,
    { kind: 'destroyBuffer' | 'destroyTexture' | 'destroyQuerySet' | 'destroyBlas' | 'destroyTlas' }
  >,
  kind: 'buffer' | 'texture' | 'query-set' | 'blas' | 'tlas',
): Result<void, RhiDebugError> {
  const entry = context.table.get(event.handleId);
  if (entry === undefined || entry.resource.kind !== kind) {
    return missingResource(eventIndex, event, event.handleId, kind);
  }
  const result = destroyReplayResource(entry.resource);
  if (result !== undefined && !result.ok) {
    return eventFailure(eventIndex, event, 'create', result.error);
  }
  context.table.delete(event.handleId);
  return ok(undefined);
}

function resolveQuerySet(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'resolveQuerySet' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  const querySet = context.table.require(
    event.querySetHandleId,
    'query-set',
    eventIndex,
    event.kind,
  );
  const destination = context.table.require(
    event.destinationHandleId,
    'buffer',
    eventIndex,
    event.kind,
  );
  if (!encoder.ok) return encoder;
  if (!querySet.ok) return querySet;
  if (!destination.ok) return destination;
  try {
    encoder.value.resolveQuerySet(
      querySet.value,
      event.firstQuery,
      event.queryCount,
      destination.value,
      event.destinationOffset,
    );
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
}

function buildAccelerationStructures(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'buildAccelerationStructures' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  return encodeAccelerationStructureBuild(
    context,
    encoder.value,
    event.blas,
    event.tlas,
    event,
    eventIndex,
  );
}

export function encodeAccelerationStructureBuild(
  context: ReplayExecutionContext,
  encoder: RecordableGPUCommandEncoder,
  blasBuilds: readonly RecordedBlasBuild[],
  tlasBuilds: readonly RecordedTlasBuild[],
  event: RhiCallEvent,
  eventIndex: number,
): Result<void, RhiDebugError> {
  if (typeof encoder.buildAccelerationStructures !== 'function') {
    return eventFailure(
      eventIndex,
      event,
      'encode',
      'command encoder does not support buildAccelerationStructures',
    );
  }
  const lookup = <K extends ReplayResource['kind']>(id: string, kind: K) =>
    context.table.require(id, kind, eventIndex, event.kind);
  const blas: GPUBlasBuildEntry[] = [];
  for (const build of blasBuilds) {
    const target = lookup(build.blasHandleId, 'blas');
    if (!target.ok) return target;
    const geometries: GPUBlasBuildEntry['geometries'][number][] = [];
    for (const geometry of build.geometries) {
      const vertexBuffer = lookup(geometry.vertexBufferHandleId, 'buffer');
      if (!vertexBuffer.ok) return vertexBuffer;
      let index: { buffer: GPUBuffer; firstIndex?: number } | undefined;
      if (geometry.index !== undefined && geometry.index !== null) {
        const indexBuffer = lookup(geometry.index.bufferHandleId, 'buffer');
        if (!indexBuffer.ok) return indexBuffer;
        index = {
          buffer: indexBuffer.value,
          ...(geometry.index.firstIndex === undefined || geometry.index.firstIndex === null
            ? {}
            : { firstIndex: geometry.index.firstIndex }),
        };
      }
      geometries.push({
        vertexBuffer: vertexBuffer.value,
        vertexStride: geometry.vertexStride,
        ...(geometry.firstVertex === undefined || geometry.firstVertex === null
          ? {}
          : { firstVertex: geometry.firstVertex }),
        ...(index === undefined ? {} : { index }),
      });
    }
    blas.push({ blas: target.value, geometries });
  }
  const tlas: GPUTlasBuildEntry[] = [];
  for (const build of tlasBuilds) {
    const target = lookup(build.tlasHandleId, 'tlas');
    if (!target.ok) return target;
    const instances: GPUTlasBuildEntry['instances'][number][] = [];
    for (const instance of build.instances) {
      const instanceBlas = lookup(instance.blasHandleId, 'blas');
      if (!instanceBlas.ok) return instanceBlas;
      instances.push({
        blas: instanceBlas.value,
        transform: instance.transform,
        customIndex: instance.customIndex,
        mask: instance.mask,
      });
    }
    tlas.push({ tlas: target.value, instances });
  }
  try {
    encoder.buildAccelerationStructures(blas, tlas);
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'encode', cause);
  }
}

async function createShaderModule(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createShaderModule' }>,
  eventIndex: number,
): Promise<Result<void, RhiDebugError>> {
  const compiled = await context.createShaderModule(context.device, { code: event.wgslCode });
  if (!compiled.ok) return eventFailure(eventIndex, event, 'create', compiled.error);
  return context.table.set(
    event.handleId,
    { kind: 'shader-module', value: compiled.value },
    eventRecord(event),
  );
}

function createTextureView(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createTextureView' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const texture = context.table.require(event.sourceHandleId, 'texture', eventIndex, event.kind);
  if (!texture.ok) return texture;
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () => texture.value.createView(projectWebGpuDescriptor('textureView', event.desc)),
    'texture-view',
    event.resultHandleId,
  );
}

function getBindGroupLayout(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'getBindGroupLayout' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const pipeline = context.table.get(event.pipelineHandleId)?.resource;
  if (pipeline?.kind !== 'render-pipeline' && pipeline?.kind !== 'compute-pipeline') {
    return missingResource(eventIndex, event, event.pipelineHandleId, 'pipeline');
  }
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () => pipeline.value.getBindGroupLayout(event.index),
    'bind-group-layout',
  );
}

const DIRECT_BIND_KINDS = {
  sampler: 'sampler',
  textureView: 'texture-view',
  accelerationStructure: 'tlas',
} as const;

function createBindGroup(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createBindGroup' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const layout = context.table.require(
    event.layoutHandleId,
    'bind-group-layout',
    eventIndex,
    event.kind,
  );
  if (!layout.ok) return layout;
  const entries: GPUBindGroupEntry[] = [];
  for (const [index, entry] of event.entries.entries()) {
    const resourceId = event.resourceHandleIds[index];
    if (resourceId === undefined) {
      return eventFailure(eventIndex, event, 'lookup', 'bind group resource handle is missing');
    }
    const resolved = context.table.get(resourceId)?.resource;
    if (entry.resourceKind === 'buffer' && resolved?.kind === 'buffer') {
      entries.push({
        binding: entry.binding,
        resource: {
          buffer: resolved.value,
          ...(entry.bufferOffset === undefined ? {} : { offset: entry.bufferOffset }),
          ...(entry.bufferSize === undefined ? {} : { size: entry.bufferSize }),
        },
      });
    } else if (
      entry.resourceKind in DIRECT_BIND_KINDS &&
      resolved?.kind === DIRECT_BIND_KINDS[entry.resourceKind as keyof typeof DIRECT_BIND_KINDS]
    ) {
      entries.push({
        binding: entry.binding,
        resource: resolved.value as unknown as GPUBindingResource,
      });
    } else {
      return missingResource(eventIndex, event, resourceId, entry.resourceKind);
    }
  }
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () => context.device.createBindGroup({ layout: layout.value, entries }),
    'bind-group',
  );
}

function createPipelineLayout(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createPipelineLayout' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const layouts: GPUBindGroupLayout[] = [];
  for (const id of event.bglHandleIds) {
    const layout = context.table.require(id, 'bind-group-layout', eventIndex, event.kind);
    if (!layout.ok) return layout;
    layouts.push(layout.value);
  }
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () => context.device.createPipelineLayout({ bindGroupLayouts: layouts }),
    'pipeline-layout',
  );
}

function createRenderPipeline(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const layout = replayPipelineLayout(context, event, eventIndex);
  if (!layout.ok) return layout;
  const { vertex, fragment } = event.desc;
  const vertexShader = vertex && shaderValue(context, event.vertexShaderModuleHandleId);
  const fragmentShader = fragment && shaderValue(context, event.fragmentShaderModuleHandleId);
  if ((vertex !== undefined && !vertexShader) || (fragment !== undefined && !fragmentShader)) {
    return eventFailure(
      eventIndex,
      event,
      'lookup',
      'render pipeline shader module handle is missing',
    );
  }
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () =>
      context.device.createRenderPipeline(
        stripUndefined({
          ...event.desc,
          layout: layout.value,
          ...(vertex === undefined || vertexShader === undefined
            ? {}
            : { vertex: stripUndefined({ ...vertex, module: vertexShader }) }),
          ...(fragment === undefined || fragmentShader === undefined
            ? {}
            : { fragment: stripUndefined({ ...fragment, module: fragmentShader }) }),
        }) as GPURenderPipelineDescriptor,
      ),
    'render-pipeline',
  );
}

function createComputePipeline(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createComputePipeline' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const layout = replayPipelineLayout(context, event, eventIndex);
  if (!layout.ok) return layout;
  const shader = shaderValue(context, event.computeShaderModuleHandleId);
  if (shader === undefined) {
    return eventFailure(
      eventIndex,
      event,
      'lookup',
      'compute pipeline shader module handle is missing',
    );
  }
  return tryCreateResource(
    context,
    eventIndex,
    event,
    () =>
      context.device.createComputePipeline(
        stripUndefined({
          ...event.desc,
          layout: layout.value,
          compute: stripUndefined({ ...event.desc.compute, module: shader }),
        }) as GPUComputePipelineDescriptor,
      ),
    'compute-pipeline',
  );
}

function replayPipelineLayout(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' | 'createComputePipeline' }>,
  eventIndex: number,
): Result<GPUPipelineLayout | 'auto', RhiDebugError> {
  return event.layoutHandleId === 'layout:auto'
    ? ok('auto')
    : context.table.require(event.layoutHandleId, 'pipeline-layout', eventIndex, event.kind);
}

function shaderValue(
  context: ReplayExecutionContext,
  id: string | undefined,
): GPUShaderModule | undefined {
  const resource = id === undefined ? undefined : context.table.get(id)?.resource;
  return resource?.kind === 'shader-module' ? resource.value : undefined;
}

function writeBuffer(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'writeBuffer' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const buffer = context.table.require(event.handleId, 'buffer', eventIndex, event.kind);
  if (!buffer.ok) return buffer;
  const bytes = blob(context.tape, event.dataHash, event, eventIndex);
  if (!bytes.ok) return bytes;
  try {
    context.queue.writeBuffer(
      buffer.value,
      event.bufferOffset,
      bytes.value as Uint8Array<ArrayBuffer>,
      0,
      event.size,
    );
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'write', cause);
  }
}

function writeTexture(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'writeTexture' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const texture = context.table.require(
    event.destination.textureHandleId,
    'texture',
    eventIndex,
    event.kind,
  );
  if (!texture.ok) return texture;
  const bytes = blob(context.tape, event.dataHash, event, eventIndex);
  if (!bytes.ok) return bytes;
  const layout = event.dataLayout;
  try {
    context.queue.writeTexture(
      {
        texture: texture.value,
        ...(event.destination.mipLevel === undefined
          ? {}
          : { mipLevel: event.destination.mipLevel }),
        ...(event.destination.origin === undefined ? {} : { origin: event.destination.origin }),
        ...(event.destination.aspect === undefined ? {} : { aspect: event.destination.aspect }),
      },
      bytes.value as Uint8Array<ArrayBuffer>,
      {
        ...(layout.offset === undefined ? {} : { offset: layout.offset }),
        ...(layout.bytesPerRow === undefined ? {} : { bytesPerRow: layout.bytesPerRow }),
        ...(layout.rowsPerImage === undefined ? {} : { rowsPerImage: layout.rowsPerImage }),
      },
      event.size,
    );
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'write', cause);
  }
}

function submit(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'submit' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const commandBuffers: GPUCommandBuffer[] = [];
  for (const id of event.cmdHandleIds) {
    const commandBuffer = context.table.require(id, 'command-buffer', eventIndex, event.kind);
    if (!commandBuffer.ok) return commandBuffer;
    commandBuffers.push(commandBuffer.value);
  }
  try {
    context.queue.submit(commandBuffers);
    return ok(undefined);
  } catch (cause) {
    return eventFailure(eventIndex, event, 'submit', cause);
  }
}

function beginRenderPass(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'beginRenderPass' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  const colors = Array.from(event.desc.colorAttachments).map((attachment, index) => {
    if (attachment === null || attachment === undefined) return null;
    const viewId = event.colorAttachmentViewHandleIds[index];
    const view = viewId === undefined ? undefined : context.table.get(viewId)?.resource;
    if (view?.kind !== 'texture-view') throw new Error(`missing color attachment view ${viewId}`);
    const resolveId = event.colorAttachmentResolveTargetHandleIds?.[index];
    const resolve = resolveId === undefined ? undefined : context.table.get(resolveId)?.resource;
    return stripUndefined({
      ...attachment,
      view: view.value,
      ...(resolve?.kind === 'texture-view' ? { resolveTarget: resolve.value } : {}),
    }) as GPURenderPassColorAttachment;
  });
  const depth =
    event.depthStencilViewHandleId === undefined
      ? undefined
      : context.table.get(event.depthStencilViewHandleId)?.resource;
  const querySet =
    event.occlusionQuerySetHandleId === undefined
      ? undefined
      : context.table.get(event.occlusionQuerySetHandleId)?.resource;
  if (event.occlusionQuerySetHandleId !== undefined && querySet?.kind !== 'query-set') {
    return missingResource(eventIndex, event, event.occlusionQuerySetHandleId, 'query-set');
  }
  const timestamp = replayTimestampWrites(context, event, eventIndex);
  if (!timestamp.ok) return timestamp;
  const descriptor: GPURenderPassDescriptor = {
    ...(event.desc.label === undefined ? {} : { label: event.desc.label }),
    ...(event.desc.maxDrawCount === undefined ? {} : { maxDrawCount: event.desc.maxDrawCount }),
    ...(timestamp.value === undefined ? {} : { timestampWrites: timestamp.value }),
    colorAttachments: colors,
    ...(depth?.kind === 'texture-view'
      ? {
          depthStencilAttachment: stripUndefined({
            ...event.desc.depthStencilAttachment,
            view: depth.value,
          }) as GPURenderPassDepthStencilAttachment,
        }
      : {}),
    ...(querySet?.kind === 'query-set' ? { occlusionQuerySet: querySet.value } : {}),
  };
  const pass = encoder.value.beginRenderPass(descriptor);
  return context.table.set(
    event.passHandleId,
    { kind: 'render-pass', value: pass },
    eventRecord(event),
  );
}

function replayTimestampWrites(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'beginRenderPass' | 'beginComputePass' }>,
  eventIndex: number,
): Result<GPURenderPassTimestampWrites | undefined, RhiDebugError> {
  if (event.desc?.timestampWrites === undefined) return ok(undefined);
  const handle = event.timestampQuerySetHandleId;
  if (handle === undefined) {
    return missingResource(eventIndex, event, 'timestamp-query-set', 'query-set');
  }
  const query = context.table.require(handle, 'query-set', eventIndex, event.kind);
  if (!query.ok) return query;
  return ok({
    ...event.desc.timestampWrites,
    querySet: query.value,
  });
}

function beginComputePass(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'beginComputePass' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  const timestamp = replayTimestampWrites(context, event, eventIndex);
  if (!timestamp.ok) return timestamp;
  const pass = encoder.value.beginComputePass({
    ...(event.desc?.label === undefined ? {} : { label: event.desc.label }),
    ...(timestamp.value === undefined ? {} : { timestampWrites: timestamp.value }),
  });
  return context.table.set(
    event.passHandleId,
    { kind: 'compute-pass', value: pass },
    eventRecord(event),
  );
}

function replayCopy(
  context: ReplayExecutionContext,
  event: Extract<
    RhiCallEvent,
    {
      kind:
        | 'copyBufferToBuffer'
        | 'copyBufferToTexture'
        | 'copyTextureToBuffer'
        | 'copyTextureToTexture';
    }
  >,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const req = <K extends ReplayResource['kind']>(id: string, kind: K) =>
    context.table.require(id, kind, eventIndex, event.kind);
  const encoder = req(event.cmdHandleId, 'command');
  if (!encoder.ok) return encoder;
  if (event.kind === 'copyBufferToBuffer') {
    const src = req(event.sourceHandleId, 'buffer');
    const dst = req(event.destinationHandleId, 'buffer');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    encoder.value.copyBufferToBuffer(
      src.value,
      event.sourceOffset,
      dst.value,
      event.destinationOffset,
      event.size,
    );
  } else if (event.kind === 'copyBufferToTexture') {
    const src = req(event.source.bufferHandleId, 'buffer');
    const dst = req(event.destination.textureHandleId, 'texture');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    const { bufferHandleId: _b, ...srcInfo } = event.source;
    const { textureHandleId: _t, ...dstInfo } = event.destination;
    encoder.value.copyBufferToTexture(
      stripUndefined({ ...srcInfo, buffer: src.value }),
      stripUndefined({ ...dstInfo, texture: dst.value }),
      event.copySize,
    );
  } else if (event.kind === 'copyTextureToBuffer') {
    const src = req(event.source.textureHandleId, 'texture');
    const dst = req(event.destination.bufferHandleId, 'buffer');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    const { textureHandleId: _t, ...srcInfo } = event.source;
    const { bufferHandleId: _b, ...dstInfo } = event.destination;
    encoder.value.copyTextureToBuffer(
      stripUndefined({ ...srcInfo, texture: src.value }),
      stripUndefined({ ...dstInfo, buffer: dst.value }),
      event.copySize,
    );
  } else {
    const src = req(event.source.textureHandleId, 'texture');
    const dst = req(event.destination.textureHandleId, 'texture');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    const { textureHandleId: _ts, ...srcInfo } = event.source;
    const { textureHandleId: _td, ...dstInfo } = event.destination;
    encoder.value.copyTextureToTexture(
      stripUndefined({ ...srcInfo, texture: src.value }),
      stripUndefined({ ...dstInfo, texture: dst.value }),
      event.copySize,
    );
  }
  return ok(undefined);
}
