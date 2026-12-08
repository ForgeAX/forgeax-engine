import type {
  BlasBuildEntry,
  Buffer,
  CommandBuffer,
  PipelineLayout,
  RenderPassColorAttachment,
  RenderPassDepthStencilAttachment,
  RhiBindingResource,
  RhiCommandEncoder,
  RhiDevice,
  RhiError,
  RhiQueue,
  RhiRenderPipelineOps,
  TlasBuildEntry,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { RhiDebugError } from '../errors';
import type { RhiCallEvent, Tape } from '../protocol/types';
import type { RecordedBlasBuild, RecordedTlasBuild } from '../types';
import {
  blob,
  checkResult,
  clearBuffer,
  commandEncoderCall,
  endPass,
  eventFailure,
  eventRecord,
  finish,
  missingResource,
  passCall,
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
  readonly device: RhiDevice;
  readonly queue: RhiQueue;
  readonly tape: Tape;
  readonly table: ResourceTable;
  readonly createShaderModule: (
    device: RhiDevice,
    desc: { readonly code: string; readonly label?: string | undefined },
  ) => Promise<Result<import('@forgeax/engine-rhi').ShaderModule, RhiError>>;
}

const DESTROY_KINDS = {
  destroyBuffer: 'buffer',
  destroyTexture: 'texture',
  destroyQuerySet: 'query-set',
  destroyBlas: 'blas',
  destroyTlas: 'tlas',
} as const;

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
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createBuffer(event.desc),
          'buffer',
        );
      case 'createTexture':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createTexture(replayTextureDescriptor(event.desc) as never),
          'texture',
        );
      case 'createQuerySet':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createQuerySet(event.desc),
          'query-set',
        );
      case 'createBlas':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createBlas(event.desc),
          'blas',
        );
      case 'createTlas':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createTlas(event.desc),
          'tlas',
        );
      case 'createSampler':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createSampler(event.desc),
          'sampler',
        );
      case 'createBindGroupLayout':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createBindGroupLayout(event.desc as never),
          'bind-group-layout',
        );
      case 'createCommandEncoder':
        return createResource(
          context,
          eventIndex,
          event,
          context.device.createCommandEncoder(event.desc),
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
        return passCall(context, event, eventIndex, 'render-pass', (pass) =>
          checkResult(
            event.kind === 'beginOcclusionQuery'
              ? pass.beginOcclusionQuery(event.queryIndex)
              : pass.endOcclusionQuery(),
            eventIndex,
            event,
            'encode',
          ),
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
          (pass, bg) => pass.setBindGroup(event.index, bg, event.dynamicOffsets),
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
        return passCall(context, event, eventIndex, 'render-pass', (p) =>
          checkResult(p.executeBundles([]), eventIndex, event, 'encode'),
        );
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
  // Depth readback uses a package-owned depth-to-color blit and thus
  // needs the source texture to be bindable on a fresh replay device.
  return { ...descriptor, usage: (descriptor.usage ?? 0) | 0x04 };
}

function createResource<K extends ReplayResource['kind']>(
  context: ReplayExecutionContext,
  eventIndex: number,
  event: RhiCallEvent,
  result: Result<NoInfer<ReplayResourceValues[K]>, RhiError>,
  kind: K,
  resourceId?: string,
): Result<void, RhiDebugError> {
  if (!result.ok) return eventFailure(eventIndex, event, 'create', result.error);
  const id = resourceId ?? ('handleId' in event ? event.handleId : undefined);
  if (id === undefined)
    return eventFailure(eventIndex, event, 'lookup', 'created resource has no handle id');
  return context.table.set(id, { kind, value: result.value } as ReplayResource, eventRecord(event));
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
  if (entry === undefined || entry.resource.kind !== kind)
    return missingResource(eventIndex, event, event.handleId, kind);
  const result = destroyReplayResource(context.device, entry.resource);
  if (result !== undefined && !result.ok)
    return eventFailure(eventIndex, event, 'create', result.error);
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
  return checkResult(
    encoder.value.resolveQuerySet(
      querySet.value,
      event.firstQuery,
      event.queryCount,
      destination.value,
      event.destinationOffset,
    ),
    eventIndex,
    event,
    'encode',
  );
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

/**
 * Encode recorded BLAS/TLAS builds with replay-device objects. Bootstrap
 * acceleration structures reuse it to rebuild their capture-start state.
 */
export function encodeAccelerationStructureBuild(
  context: ReplayExecutionContext,
  encoder: RhiCommandEncoder,
  blasBuilds: readonly RecordedBlasBuild[],
  tlasBuilds: readonly RecordedTlasBuild[],
  event: RhiCallEvent,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const lookup = <K extends ReplayResource['kind']>(id: string, kind: K) =>
    context.table.require(id, kind, eventIndex, event.kind);
  const blas: BlasBuildEntry[] = [];
  for (const build of blasBuilds) {
    const target = lookup(build.blasHandleId, 'blas');
    if (!target.ok) return target;
    const geometries: BlasBuildEntry['geometries'][number][] = [];
    for (const geometry of build.geometries) {
      const vertexBuffer = lookup(geometry.vertexBufferHandleId, 'buffer');
      if (!vertexBuffer.ok) return vertexBuffer;
      let index: { buffer: Buffer; firstIndex?: number } | undefined;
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
  const tlas: TlasBuildEntry[] = [];
  for (const build of tlasBuilds) {
    const target = lookup(build.tlasHandleId, 'tlas');
    if (!target.ok) return target;
    const instances: TlasBuildEntry['instances'][number][] = [];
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
  return checkResult(encoder.buildAccelerationStructures(blas, tlas), eventIndex, event, 'encode');
}

async function createShaderModule(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createShaderModule' }>,
  eventIndex: number,
): Promise<Result<void, RhiDebugError>> {
  return createResource(
    context,
    eventIndex,
    event,
    await context.createShaderModule(context.device, { code: event.wgslCode }),
    'shader-module',
  );
}

function createTextureView(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createTextureView' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const texture = context.table.require(event.sourceHandleId, 'texture', eventIndex, event.kind);
  if (!texture.ok) return texture;
  return createResource(
    context,
    eventIndex,
    event,
    context.device.createTextureView(texture.value, event.desc),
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
  if (pipeline?.kind !== 'render-pipeline' && pipeline?.kind !== 'compute-pipeline')
    return missingResource(eventIndex, event, event.pipelineHandleId, 'pipeline');
  return createResource(
    context,
    eventIndex,
    event,
    ok(
      (pipeline.value as typeof pipeline.value & RhiRenderPipelineOps).getBindGroupLayout(
        event.index,
      ),
    ),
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
  const entries: Array<{ binding: number; resource: RhiBindingResource }> = [];
  for (const [index, entry] of event.entries.entries()) {
    const resourceId = event.resourceHandleIds[index];
    if (resourceId === undefined)
      return eventFailure(eventIndex, event, 'lookup', 'bind group resource handle is missing');
    const resolved = context.table.get(resourceId)?.resource;
    if (entry.resourceKind === 'buffer' && resolved?.kind === 'buffer') {
      entries.push({
        binding: entry.binding,
        resource: {
          kind: 'buffer',
          value: {
            buffer: resolved.value,
            ...(entry.bufferOffset === undefined ? {} : { offset: entry.bufferOffset }),
            ...(entry.bufferSize === undefined ? {} : { size: entry.bufferSize }),
          },
        },
      });
    } else if (
      entry.resourceKind in DIRECT_BIND_KINDS &&
      resolved?.kind === DIRECT_BIND_KINDS[entry.resourceKind as keyof typeof DIRECT_BIND_KINDS]
    ) {
      entries.push({
        binding: entry.binding,
        resource: { kind: entry.resourceKind, value: resolved.value } as RhiBindingResource,
      });
    } else {
      return missingResource(eventIndex, event, resourceId, entry.resourceKind);
    }
  }
  return createResource(
    context,
    eventIndex,
    event,
    context.device.createBindGroup({ layout: layout.value, entries }),
    'bind-group',
  );
}

function createPipelineLayout(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createPipelineLayout' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const layouts: import('@forgeax/engine-rhi').BindGroupLayout[] = [];
  for (const id of event.bglHandleIds) {
    const layout = context.table.require(id, 'bind-group-layout', eventIndex, event.kind);
    if (!layout.ok) return layout;
    layouts.push(layout.value);
  }
  return createResource(
    context,
    eventIndex,
    event,
    context.device.createPipelineLayout({ bindGroupLayouts: layouts }),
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
  return createResource(
    context,
    eventIndex,
    event,
    context.device.createRenderPipeline({
      ...event.desc,
      layout: layout.value,
      ...(vertex === undefined ? {} : { vertex: { ...vertex, module: vertexShader } }),
      ...(fragment === undefined ? {} : { fragment: { ...fragment, module: fragmentShader } }),
    } as never),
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
  if (shader === undefined)
    return eventFailure(
      eventIndex,
      event,
      'lookup',
      'compute pipeline shader module handle is missing',
    );
  return createResource(
    context,
    eventIndex,
    event,
    context.device.createComputePipeline({
      ...event.desc,
      layout: layout.value,
      compute: { ...event.desc.compute, module: shader },
    } as never),
    'compute-pipeline',
  );
}

function replayPipelineLayout(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'createRenderPipeline' | 'createComputePipeline' }>,
  eventIndex: number,
): Result<PipelineLayout | 'auto', RhiDebugError> {
  return event.layoutHandleId === 'layout:auto'
    ? ok('auto')
    : context.table.require(event.layoutHandleId, 'pipeline-layout', eventIndex, event.kind);
}

function shaderValue(
  context: ReplayExecutionContext,
  id: string | undefined,
): import('@forgeax/engine-rhi').ShaderModule | undefined {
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
  return checkResult(
    context.queue.writeBuffer(buffer.value, event.bufferOffset, bytes.value, 0, event.size),
    eventIndex,
    event,
    'write',
  );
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
  const { destination: dst, dataLayout: layout } = event;
  return checkResult(
    context.queue.writeTexture(
      {
        texture: texture.value,
        mipLevel: dst.mipLevel ?? 0,
        origin: dst.origin,
        aspect: dst.aspect,
      } as never,
      bytes.value,
      {
        offset: layout.offset ?? 0,
        ...(layout.bytesPerRow === undefined ? {} : { bytesPerRow: layout.bytesPerRow }),
        ...(layout.rowsPerImage === undefined ? {} : { rowsPerImage: layout.rowsPerImage }),
      },
      event.size,
    ),
    eventIndex,
    event,
    'write',
  );
}

function submit(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'submit' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const commandBuffers: CommandBuffer[] = [];
  for (const id of event.cmdHandleIds) {
    const commandBuffer = context.table.require(id, 'command-buffer', eventIndex, event.kind);
    if (!commandBuffer.ok) return commandBuffer;
    commandBuffers.push(commandBuffer.value);
  }
  return checkResult(context.queue.submit(commandBuffers), eventIndex, event, 'submit');
}

function beginRenderPass(
  context: ReplayExecutionContext,
  event: Extract<RhiCallEvent, { kind: 'beginRenderPass' }>,
  eventIndex: number,
): Result<void, RhiDebugError> {
  const encoder = context.table.require(event.cmdHandleId, 'command', eventIndex, event.kind);
  if (!encoder.ok) return encoder;
  const colors = Array.from(event.desc.colorAttachments).map((attachment, index) => {
    if (attachment === null || attachment === undefined) return attachment;
    const viewId = event.colorAttachmentViewHandleIds[index];
    const view = viewId === undefined ? undefined : context.table.get(viewId)?.resource;
    if (view?.kind !== 'texture-view') throw new Error(`missing color attachment view ${viewId}`);
    const resolveId = event.colorAttachmentResolveTargetHandleIds?.[index];
    const resolve = resolveId === undefined ? undefined : context.table.get(resolveId)?.resource;
    return {
      ...attachment,
      view: view.value,
      ...(resolve?.kind === 'texture-view' ? { resolveTarget: resolve.value } : {}),
    } as RenderPassColorAttachment;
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
  const descriptor = {
    ...event.desc,
    ...(timestamp.value === undefined ? {} : { timestampWrites: timestamp.value }),
    colorAttachments: colors,
    ...(depth?.kind === 'texture-view'
      ? {
          depthStencilAttachment: {
            ...event.desc.depthStencilAttachment,
            view: depth.value,
          } as RenderPassDepthStencilAttachment,
        }
      : {}),
    ...(querySet?.kind === 'query-set' ? { occlusionQuerySet: querySet.value } : {}),
  };
  const pass = encoder.value.beginRenderPass(descriptor as never);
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
): Result<import('@forgeax/engine-rhi').RenderPassTimestampWrites | undefined, RhiDebugError> {
  if (event.desc?.timestampWrites === undefined) return ok(undefined);
  const handle = event.timestampQuerySetHandleId;
  if (handle === undefined)
    return missingResource(eventIndex, event, 'timestamp-query-set', 'query-set');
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
    encoder.value.copyBufferToTexture(
      { ...event.source, buffer: src.value },
      { ...event.destination, texture: dst.value },
      event.copySize,
    );
  } else if (event.kind === 'copyTextureToBuffer') {
    const src = req(event.source.textureHandleId, 'texture');
    const dst = req(event.destination.bufferHandleId, 'buffer');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    encoder.value.copyTextureToBuffer(
      { ...event.source, texture: src.value },
      { ...event.destination, buffer: dst.value },
      event.copySize,
    );
  } else {
    const src = req(event.source.textureHandleId, 'texture');
    const dst = req(event.destination.textureHandleId, 'texture');
    if (!src.ok) return src;
    if (!dst.ok) return dst;
    encoder.value.copyTextureToTexture(
      { ...event.source, texture: src.value },
      { ...event.destination, texture: dst.value },
      event.copySize,
    );
  }
  return ok(undefined);
}
