// Opt-in comparison of a completed, unpartitioned cut. No changes to selected
// or fallback draws. The caller owns the outputs until the final consumer.
import type {
  KernelBindGroupLayoutEntry,
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_FRONT_FACE_CW,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import type {
  ClusterLodBatchDispatchPlan,
  ClusterLodPreparedViewPlan,
  RegisteredClusterLodAsset,
} from './cluster-lod-controller.js';
import { type ClusterRasterInput, planClusterRaster } from './cluster-lod-fine-raster.js';
import {
  buildClusterRasterWgsl,
  CLUSTER_RASTER_BIN,
  CLUSTER_RASTER_PUBLISH,
} from './cluster-lod-raster-wgsl.js';
import { CLUSTER_LOD_DRAW_PAIR_BYTES } from './cluster-lod-types.js';

export { classifyClusterRasterBounds } from './cluster-lod-fine-raster.js';

const vertex = 1,
  fragment = 2,
  compute = 4;
type Stages<T> = Readonly<Record<'clear' | 'bin' | 'publish' | 'hardware' | 'software', T>>;

function buffer(
  binding: number,
  type: GPUBufferBindingType,
  visibility = compute,
): KernelBindGroupLayoutEntry {
  return { binding, visibility, buffer: { type } };
}

function rasterLayout(
  stage: number,
  output: ClusterRasterInput['output'],
): KernelBindGroupLayoutEntry[] {
  const writer = stage === vertex ? fragment : compute;
  return [
    buffer(0, 'uniform', stage | writer),
    ...[1, 2, 3, 4, 5].map((i) => buffer(i, 'read-only-storage', stage)),
    output === 'visibility'
      ? { binding: 6, visibility: writer, storageTexture: { access: 'atomic', format: 'r64uint' } }
      : buffer(6, 'storage', writer),
  ];
}

/** Register once per output and device. Visibility requires supportsTextureAtomic64. */
export function buildClusterRasterPrograms(
  output: ClusterRasterInput['output'],
): Stages<KernelShaderProgramDesc> {
  const dispatch = (
    code: string,
    entry: string,
    layout: KernelBindGroupLayoutEntry[],
  ): KernelShaderProgramDesc => ({
    code,
    layoutFamilyId: 0,
    computeEntryPoint: entry,
    bindGroupLayouts: [layout],
    label: `cluster-raster-${entry}`,
  });
  return {
    clear: dispatch(CLUSTER_RASTER_BIN, 'clearBin', [buffer(7, 'storage')]),
    bin: dispatch(CLUSTER_RASTER_BIN, 'binClusters', [
      buffer(0, 'uniform'),
      ...[1, 2, 3, 4, 5, 6].map((i) => buffer(i, 'read-only-storage')),
      buffer(7, 'storage'),
      buffer(8, 'read-only-storage'),
    ]),
    publish: dispatch(CLUSTER_RASTER_PUBLISH, 'publishBin', [
      buffer(0, 'read-only-storage'),
      buffer(1, 'storage'),
    ]),
    hardware: {
      code: buildClusterRasterWgsl('hardware', output),
      vertexEntryPoint: 'pullCluster',
      fragmentEntryPoint: 'writeHardware',
      layoutFamilyId: 0,
      bindGroupLayouts: [rasterLayout(vertex, output)],
      vertexBufferLayouts: [],
      colorTargets: [],
      depthStencil: { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: false },
      label: 'cluster-raster-hardware',
    },
    software: dispatch(
      buildClusterRasterWgsl('software', output),
      'rasterClusters',
      rasterLayout(compute, output),
    ),
  };
}

export interface ClusterRasterRequest
  extends Pick<
    ClusterRasterInput,
    | 'width'
    | 'height'
    | 'viewProj'
    | 'projectionY'
    | 'far'
    | 'firstVisible'
    | 'deviceGeneration'
    | 'compiled'
  > {
  readonly device: Pick<RenderKernelExecutionTarget, 'supportsTextureAtomic64'>;
  readonly programs: Stages<ShaderProgramId>;
  /** Zero-initialized reversed-Z storage, shared by both routes. */
  readonly target:
    | { readonly output: 'visibility'; readonly texture: TextureId }
    | { readonly output: 'depth'; readonly buffer: BufferId; readonly bytes: number };
  /** Uploaded once from this registration's FXCL rasterBoundsBytes. */
  readonly bounds: { readonly asset: RegisteredClusterLodAsset; readonly buffer: BufferId };
  /** Separate storage/indirect args (32 bytes) and storage bin (32 + four bytes per slot). */
  readonly scratch: { readonly args: BufferId; readonly bin: BufferId; readonly binBytes: number };
}

export interface PreparedClusterRaster {
  readonly programs: Stages<ShaderProgramId>;
  readonly args: BufferId;
  readonly clear: BindingSetId;
  readonly bin: BindingSetId;
  readonly publish: BindingSetId;
  readonly raster: BindingSetId;
  readonly x: number;
  readonly y: number;
  readonly state: number;
  readonly software: boolean;
}

const faceBits = RENDER_STATE_CULL_BACK | RENDER_STATE_CULL_FRONT | RENDER_STATE_FRONT_FACE_CW;

// The controller has already checked rigid transforms and opaque materials.
// One raster pipeline can only represent one winding, cull mode and stride.
function batchLayout(view: ClusterLodPreparedViewPlan, index: number, first: number) {
  const batch = view.dispatches[index],
    initial = view.draws[first];
  if (
    !batch ||
    !initial ||
    !batch.hierarchyTraverse ||
    batch.hierarchyTraverse.compactReferences ||
    batch.reuseSelection
  )
    return;
  const state = initial.renderStateBits & faceBits;
  if (state & RENDER_STATE_CULL_FRONT) return;
  for (let i = 0; i < batch.batchSize; i++) {
    const draw = view.draws[first + i];
    if (
      !draw ||
      draw.fallbackOnly ||
      draw.meshId !== batch.asset.meshId ||
      draw.drawPairBuffer !== batch.drawPairsBuffer ||
      draw.selectedDrawByteOffset !== i * CLUSTER_LOD_DRAW_PAIR_BYTES ||
      draw.vertexStrideBytes !== initial.vertexStrideBytes ||
      (draw.renderStateBits & faceBits) !== state
    )
      return;
  }
  return {
    batch,
    hierarchy: batch.hierarchyTraverse,
    state,
    vertexStrideBytes: initial.vertexStrideBytes,
  };
}

function validStorage(batch: ClusterLodBatchDispatchPlan, request: ClusterRasterRequest): boolean {
  const { bounds, scratch, target } = request;
  const { asset } = batch;
  const separate = (id: BufferId) =>
    id > 0 &&
    id !== bounds.buffer &&
    id !== batch.drawPairsBuffer &&
    id !== batch.outputIndexBuffer &&
    id !== batch.selectParamsBuffer &&
    id !== batch.countersBuffer &&
    id !== batch.debugBufferForEmit &&
    id !== batch.hierarchyTraverse?.visibleRecordsBuffer &&
    id !== asset.groupsBuffer &&
    id !== asset.clustersBuffer &&
    id !== asset.sourceIndicesBuffer &&
    id !== asset.fallbackIndexBuffer;
  if (
    bounds.asset !== asset ||
    !bounds.buffer ||
    !Number.isSafeInteger(scratch.binBytes) ||
    !separate(scratch.bin) ||
    !separate(scratch.args) ||
    scratch.bin === scratch.args
  )
    return false;
  if (target.output === 'visibility') return target.texture > 0;
  return (
    separate(target.buffer) &&
    target.buffer !== scratch.bin &&
    target.buffer !== scratch.args &&
    Number.isSafeInteger(target.bytes) &&
    target.bytes >= request.width * request.height * 4
  );
}

/** Call during graph preparation after selection. Rejection leaves the normal pipeline untouched. */
export function prepareClusterRaster(
  res: Pick<KernelGraphFrameResources, 'writeUniform' | 'beginBindingSet'>,
  view: ClusterLodPreparedViewPlan,
  index: number,
  firstDraw: number,
  request: ClusterRasterRequest,
): PreparedClusterRaster | undefined {
  if (!view.active || view.isShadow || view.occlusion) return;
  const layout = batchLayout(view, index, firstDraw);
  if (!layout) return;
  const { batch, hierarchy, state, vertexStrideBytes } = layout;
  const { asset } = batch;
  const { programs, scratch, target, bounds } = request;
  if (!validStorage(batch, request)) return;
  const p = planClusterRaster({
    ...request,
    output: target.output,
    textureAtomic64: request.device.supportsTextureAtomic64 === true,
    softwareProgram: programs.software,
    vertexStrideBytes,
    frontFace: state & RENDER_STATE_FRONT_FACE_CW ? 'cw' : 'ccw',
    twoSided: (state & RENDER_STATE_CULL_BACK) === 0,
    batchSize: batch.batchSize,
    visibleRecordStride: hierarchy.visibleRecordStride,
    clusterCount: asset.tables.clusterCount,
    sectionCount: asset.sectionCount,
    rasterBoundsBytes: asset.tables.rasterBoundsBytes,
  });
  if (!p || scratch.binBytes < p.binBytes) return;
  const slice = res.writeUniform(p.uniforms);
  const common = () => {
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, slice.offset, slice.length);
    b.bindBuffer(1, batch.selectParamsBuffer);
    b.bindBuffer(2, hierarchy.visibleRecordsBuffer);
    return b;
  };
  const clear = res.beginBindingSet().bindBuffer(7, scratch.bin).finish();
  const bin = common()
    .bindBuffer(3, batch.countersBuffer)
    .bindBuffer(4, asset.groupsBuffer)
    .bindBuffer(5, asset.clustersBuffer)
    .bindBuffer(6, bounds.buffer)
    .bindBuffer(7, scratch.bin)
    .bindBuffer(8, batch.drawPairsBuffer)
    .finish();
  const publish = res
    .beginBindingSet()
    .bindBuffer(0, scratch.bin)
    .bindBuffer(1, scratch.args)
    .finish();
  const raster = common()
    .bindBuffer(3, scratch.bin)
    .bindBuffer(4, asset.sourceIndicesBuffer)
    .bindMeshVertexBuffer(5, asset.meshId);
  if (target.output === 'visibility') raster.bindTexture(6, target.texture);
  else raster.bindBuffer(6, target.buffer);
  return {
    programs,
    args: scratch.args,
    clear,
    bin,
    publish,
    raster: raster.finish(),
    x: Math.ceil(hierarchy.visibleRecordStride / 64),
    y: batch.batchSize,
    state: state | RENDER_STATE_DEPTH_ALWAYS,
    software: p.software,
  };
}

export function encodeClusterRasterBins(
  pass: KernelGraphComputeEncoder,
  p: PreparedClusterRaster,
): void {
  pass.dispatch(p.programs.clear, p.clear, 0, 0, 1, 1, 1);
  pass.dispatch(p.programs.bin, p.bin, 0, 0, p.x, p.y, 1);
  pass.dispatch(p.programs.publish, p.publish, 0, 0, 1, 1, 1);
}

/** Depth-only attachment for raster extent, one sample, no depth writes or color attachments. */
export function encodeClusterRasterHardware(
  pass: KernelGraphRasterEncoder,
  p: PreparedClusterRaster,
): void {
  pass.setShaderPipeline(p.programs.hardware, p.state, 0, 0);
  pass.setBindGroup(0, p.raster);
  pass.drawIndirect(p.args, 16);
}

export function encodeClusterRasterSoftware(
  pass: KernelGraphComputeEncoder,
  p: PreparedClusterRaster,
): void {
  if (p.software) pass.dispatchIndirect(p.programs.software, p.raster, p.args, 0);
}
