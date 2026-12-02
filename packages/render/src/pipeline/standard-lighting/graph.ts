import type {
  GraphAccess,
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type { RhiComputePassEncoder } from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { GPU_TEXTURE_USAGE_COPY_SRC } from '../../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../../gpu-usage';
import { getOrCreateHdrpBuffers, type HdrpBuffers } from '../../hdrp-buffers';
import type { _InternalRenderPipelineContext } from '../../record/render-context';
import type { RenderPipelineFrame } from '../../render-pipeline';
import type { StandardClusterTextureExtent } from './texture';
import { standardClusterTextureLayout } from './texture';
import type { StandardTopologyInputValue } from './topology';

/** Graph resources projected from one Standard lighting topology input. */
interface StandardClusterStorageGraphBuffers {
  readonly kind: 'storage';
  readonly lightData: GraphBuffer;
  readonly clusterGrid: GraphBuffer;
  readonly lightIndexList: GraphBuffer;
  readonly clusterUniform: GraphBuffer;
  readonly lightBounds: GraphBuffer;
}

export type StandardClusterGraphBuffers =
  | StandardClusterStorageGraphBuffers
  | {
      readonly kind: 'texture';
      readonly texture: GraphTextureView;
      readonly clusterUniform: GraphBuffer;
      readonly textureLayout: ReturnType<typeof standardClusterTextureLayout>;
      readonly resolve: (frame: RenderPipelineFrame) => Extract<HdrpBuffers, { kind: 'texture' }>;
    };

/** Stable graph-time projection; never retain a frame's typed-array payload. */
interface StandardClusterGraphDescriptor {
  readonly grid: { readonly x: number; readonly y: number; readonly z: number };
  readonly extent?: StandardClusterTextureExtent | undefined;
}

function projectDescriptor(
  input: StandardTopologyInputValue,
  extent?: StandardClusterTextureExtent,
): StandardClusterGraphDescriptor {
  const { x, y, z } = input.prepared.layout.grid;
  return { grid: { x, y, z }, ...(extent === undefined ? {} : { extent }) };
}

function resolveBuffers(
  frame: RenderPipelineFrame,
  descriptor: StandardClusterGraphDescriptor,
): HdrpBuffers {
  const internal = frame as _InternalRenderPipelineContext;
  const buffers = getOrCreateHdrpBuffers(internal.runtime, descriptor.grid, descriptor.extent);
  if (buffers === null) throw new Error('Standard persistent buffer allocation failed');
  return buffers;
}

/** Resolve membership execution from the frame's current prepared payload. */
export function shouldExecuteStandardClusterMembershipPass(frame: RenderPipelineFrame): boolean {
  const standardLighting = (frame as _InternalRenderPipelineContext).standardLighting;
  return (
    standardLighting?.kind === 'clustered' &&
    standardLighting.transport.kind === 'compute-storage' &&
    standardLighting.prepared.local.length > 0
  );
}

/** Only the punctual shadow projector reads this light-row buffer. Resolve the physical
 * owner of the recording frame, including after a Cluster grid replacement. */
export function importForwardShadowLightData(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  byteLength: number,
): Result<GraphBuffer, RenderGraphError> {
  return graph.importBuffer(
    'hdrp-light-data',
    { size: byteLength, usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST },
    (frame) => {
      const internal = frame as _InternalRenderPipelineContext;
      const lights = internal.standardLighting;
      if (lights?.kind !== 'clustered')
        throw new Error('The projected shadow requires current light rows');
      const buffers = getOrCreateHdrpBuffers(internal.runtime, lights.prepared.layout.grid);
      if (buffers?.kind !== 'storage')
        throw new Error('The projected shadow requires storage light rows');
      return buffers.lightDataBuffer;
    },
  );
}

/** Import this lane's light tables and schedule their producer before any receiver. */
export function addStandardClusters(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  lighting: StandardTopologyInputValue,
  extent?: StandardClusterTextureExtent,
): Result<StandardClusterGraphBuffers | null, RenderGraphError> {
  const buffers = importStandardClusterBuffers(graph, lighting, extent);
  if (!buffers.ok || buffers.value === null) return buffers;
  const membership = addStandardClusterMembershipPass(graph, lighting, buffers.value);
  return membership.ok ? buffers : membership;
}

/** Import the shared Standard Cluster buffers with sizes derived from layout. */
export function importStandardClusterBuffers(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTopologyInputValue,
  extent?: StandardClusterTextureExtent,
): Result<StandardClusterGraphBuffers | null, RenderGraphError> {
  if (input.kind !== 'clustered') return ok(null);
  const layout = input.prepared.layout;
  const descriptor = projectDescriptor(input, extent);
  const clusterUniform = graph.importBuffer(
    'hdrp-cluster-uniform',
    {
      size: input.transport.clusterUniformBytes,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    },
    (frame) => resolveBuffers(frame, descriptor).clusterUniformBuffer,
  );
  if (!clusterUniform.ok) return clusterUniform;
  if (input.transport.kind === 'cpu-texture') {
    const textureLayout = standardClusterTextureLayout(
      layout,
      input.transport.lightDataSlotBytes,
      extent,
    );
    const resolveTexture = (frame: RenderPipelineFrame) => {
      const buffers = resolveBuffers(frame, descriptor);
      if (buffers.kind !== 'texture') throw new Error('Standard texture transport changed');
      return buffers;
    };
    const texture = graph.importTexture(
      'standard-cluster-tables',
      {
        size: {
          width: textureLayout.width,
          height: textureLayout.height,
          depthOrArrayLayers: 1,
        },
        format: 'rgba32uint',
        usage: 0x02 | 0x04 | GPU_TEXTURE_USAGE_COPY_SRC | (extent?.atmosphere ? 0x10 : 0),
      },
      (frame) => resolveTexture(frame).texture,
    );
    if (!texture.ok) return texture;
    const view = graph.importView(
      texture.value,
      { dimension: '2d' },
      (frame) => resolveTexture(frame).view,
    );
    if (!view.ok) return view;
    return ok({
      kind: 'texture',
      texture: view.value,
      clusterUniform: clusterUniform.value,
      textureLayout,
      resolve: resolveTexture,
    });
  }
  const storage = (frame: RenderPipelineFrame) => {
    const buffers = resolveBuffers(frame, descriptor);
    if (buffers.kind !== 'storage') throw new Error('Standard storage transport changed');
    return buffers;
  };
  const usage = GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST;
  const importStorage = (
    label: string,
    size: number,
    pick: (b: Extract<HdrpBuffers, { kind: 'storage' }>) => import('@forgeax/engine-rhi').Buffer,
  ) => graph.importBuffer(label, { size, usage }, (frame) => pick(storage(frame)));
  const lightData = importStorage(
    'hdrp-light-data',
    layout.lightDataSlotCount * input.transport.lightDataSlotBytes,
    (b) => b.lightDataBuffer,
  );
  if (!lightData.ok) return lightData;
  const clusterGrid = importStorage(
    'hdrp-cluster-grid',
    layout.clusterGridU32Length * 4,
    (b) => b.clusterGridBuffer,
  );
  if (!clusterGrid.ok) return clusterGrid;
  const lightIndexList = importStorage(
    'hdrp-light-index-list',
    layout.lightIndexListCapacity * 4,
    (b) => b.lightIndexListBuffer,
  );
  if (!lightIndexList.ok) return lightIndexList;
  const lightBounds = importStorage(
    'hdrp-light-bounds',
    layout.lightBoundsInt32Length * 4,
    (b) => b.lightBoundsBuffer,
  );
  if (!lightBounds.ok) return lightBounds;
  return ok({
    kind: 'storage',
    lightData: lightData.value,
    clusterGrid: clusterGrid.value,
    lightIndexList: lightIndexList.value,
    clusterUniform: clusterUniform.value,
    lightBounds: lightBounds.value,
  });
}

/** Accesses used by raster consumers of the shared Cluster payload. */
export function standardClusterReadAccesses(
  buffers: StandardClusterGraphBuffers,
): readonly GraphAccess[] {
  if (buffers.kind === 'texture')
    return [
      { resource: buffers.texture, usage: 'sampled-read' },
      { resource: buffers.clusterUniform, usage: 'uniform-read' },
    ];
  return [
    { resource: buffers.lightData, usage: 'storage-read' },
    { resource: buffers.clusterGrid, usage: 'storage-read' },
    { resource: buffers.lightIndexList, usage: 'storage-read' },
    { resource: buffers.clusterUniform, usage: 'uniform-read' },
  ];
}

export function addStandardClusterMembershipPass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: StandardTopologyInputValue,
  buffers: StandardClusterGraphBuffers,
): Result<void, RenderGraphError> {
  if (input.kind !== 'clustered') return ok(undefined);
  if (input.transport.kind !== 'compute-storage') return ok(undefined);
  if (buffers.kind !== 'storage') throw new Error('GPU membership requires storage transport');
  const { grid } = projectDescriptor(input);
  return graph.addComputePass('cluster-membership-producer', {
    accesses: [
      { resource: buffers.clusterGrid, usage: 'storage-read-write' },
      { resource: buffers.clusterUniform, usage: 'uniform-read' },
      { resource: buffers.lightBounds, usage: 'storage-read' },
      { resource: buffers.lightIndexList, usage: 'storage-write' },
    ],
    // Keep the clustered graph/ABI stable for a directional-only frame, but
    // do not require a producer bind group when there is no local corpus to
    // bin.  The zero-length prepared payload is already the complete result;
    // executing this pass would only turn an otherwise valid frame into a
    // null-backend encode failure.
    executeIf: shouldExecuteStandardClusterMembershipPass,
    encodeDirect: (pass, frame) => encodeStandardClusterMembership(pass, frame, grid),
  });
}

/** Encode the compute-storage producer with this view's prepared light grid. */
export function encodeStandardClusterMembership(
  pass: RhiComputePassEncoder,
  frame: RenderPipelineFrame,
  grid: StandardClusterGraphDescriptor['grid'],
): void {
  const internal = frame as _InternalRenderPipelineContext;
  const pipeline = internal.pipelineState.hdrpClusterMembershipPipeline;
  const bindings = internal.hdrpClusterMembershipBindGroup;
  if (pipeline === null || bindings === null) {
    throw new Error(
      'standard-cluster-transport-unavailable: selected compute Cluster producer is not ready',
    );
  }
  const { x, y, z } = grid;
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindings);
  pass.dispatchWorkgroups(Math.ceil((x * y * z) / 64));
}
