import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphTextureRef,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import type {
  ClusterLodBatchDispatchPlan,
  ClusterLodPreparedViewPlan,
} from './cluster-lod-controller.js';
import { CLUSTER_DEPTH_PARTITION, CLUSTER_DEPTH_REDUCE } from './cluster-lod-hzb-wgsl.js';
import { CLUSTER_LOD_FRUSTUM_UNIFORM_BYTES } from './cluster-lod-traversal-wgsl.js';
import { CLUSTER_LOD_DRAW_PAIR_BYTES } from './cluster-lod-types.js';
import {
  eligibleDepthStream,
  type StaticDepthEntry,
  StaticInstanceDepth,
} from './static-instance-depth.js';

const GPU_USAGE_STORAGE_COPY_DST_SRC = 0x0080 | 0x0008 | 0x0004;
const GPU_STAGE_COMPUTE = 0x4;
export const CLUSTER_LOD_HZB_MAX_ROWS = 8192;
export function canOcclude(plan: ClusterLodPreparedViewPlan): boolean {
  return (
    plan.active &&
    plan.dispatches.length > 0 &&
    plan.dispatches.every(
      (b) =>
        b.hierarchyTraverse !== undefined &&
        !b.emitDebugMeta &&
        b.asset.sectionCount === 1 &&
        b.batchSize <= CLUSTER_LOD_HZB_MAX_ROWS &&
        !b.reuseSelection,
    )
  );
}

interface DepthLevel {
  readonly width: number;
  readonly height: number;
  readonly uniform: Uint32Array;
}

export function clusterDepthLayout(width: number, height: number) {
  const levels: DepthLevel[] = [];
  let words = 0,
    src = 0;
  do {
    const uniform = new Uint32Array([width, height, src, words]);
    width = Math.ceil(width / 2);
    height = Math.ceil(height / 2);
    levels.push({ width, height, uniform });
    src = words;
    words += width * height;
  } while (width > 1 || height > 1);
  return { levels, bytes: words * 4 };
}

type Dispatch = { shader: ShaderProgramId; bg: BindingSetId; x: number; y: number };
function commands(pass: KernelGraphComputeEncoder, list: Dispatch[]) {
  for (const d of list) pass.dispatch(d.shader, d.bg, 0, 0, d.x, d.y, 1);
}
function storage(binding: number, writable = false): KernelBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPU_STAGE_COMPUTE,
    buffer: { type: writable ? 'storage' : 'read-only-storage' },
  };
}
const uniform: KernelBindGroupLayoutEntry = {
  binding: 0,
  visibility: GPU_STAGE_COMPUTE,
  buffer: { type: 'uniform' },
};
const partitionLayout = [
  uniform,
  storage(1),
  storage(2),
  storage(3),
  storage(4, true),
  storage(5, true),
  storage(6, true),
  storage(7),
  storage(8, true),
];
const reduceLayout: KernelBindGroupLayoutEntry[] = [
  uniform,
  {
    binding: 1,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
  storage(2, true),
];

export class ClusterLodHzb {
  private buffer: BufferId | undefined;
  private reduce: ShaderProgramId | undefined;
  private partition: ShaderProgramId | undefined;
  private levels: DepthLevel[] = [];
  private width = 0;
  private height = 0;
  private instances?: StaticInstanceDepth | undefined;
  private valid = false;
  private submitted = false;
  private viewKey = 'default';
  private historyVersion = 0;
  private written = false;
  private preparation: 'idle' | 'bypassed' | 'ready' = 'idle';
  private readonly prev = new Float32Array(16);
  private readonly curr = new Float32Array(16);
  private readonly initial: Dispatch[] = [];
  private readonly retest: Dispatch[] = [];
  private readonly finish: Dispatch[] = [];
  private readonly build: Dispatch[] = [];
  private readonly bytes = new Uint32Array(20 + CLUSTER_LOD_HZB_MAX_ROWS / 32);
  private readonly floats = new Float32Array(this.bytes.buffer);
  private readonly deferred = new Set<ClusterLodBatchDispatchPlan>();
  private readonly selectionBytes = new Uint8Array(CLUSTER_LOD_FRUSTUM_UNIFORM_BYTES);
  private readonly selectionWords = new Uint32Array(this.selectionBytes.buffer);

  private readonly staticIds = new Set<number>();
  private pyramidBytes = 0;
  get bufferBytes() {
    return this.pyramidBytes + (this.instances?.allocatedBytes ?? 0);
  }
  constructor(
    private readonly assets: KernelAssetApi,
    private readonly limit: number,
  ) {}

  defers(batch: ClusterLodBatchDispatchPlan): boolean {
    return this.deferred.has(batch);
  }

  // writeUniform snapshots the bytes. Leave the retained frustum untouched
  // for cold frames. A non-zero source length enables fused validation.
  referenceFrustum(batch: ClusterLodBatchDispatchPlan, frustum: Uint8Array): Uint8Array {
    this.selectionBytes.set(frustum);
    this.selectionWords[27] = batch.asset.tables.indices.length;
    return this.selectionBytes;
  }

  beginFrame() {
    if (!this.ready && this.buffer) this.release();
    this.instances?.beginFrame();
    this.valid = this.submitted;
    this.submitted = false;
    this.written = false;
    this.preparation = 'idle';
    this.deferred.clear();
    this.initial.length = this.retest.length = this.finish.length = this.build.length = 0;
  }
  commit() {
    if (!this.written) return;
    this.prev.set(this.curr);
    this.submitted = true;
    this.written = false;
  }
  private release() {
    this.instances?.dispose();
    this.instances = undefined;
    if (this.buffer) this.assets.destroyBuffer(this.buffer);
    this.buffer = undefined;
    this.pyramidBytes = 0;
    this.valid = false;
  }
  dispose() {
    this.release();
    if (this.reduce) this.assets.destroyShaderProgram(this.reduce);
    if (this.partition) this.assets.destroyShaderProgram(this.partition);
  }
  private register(code: string, entry: string, layout: KernelBindGroupLayoutEntry[]) {
    const result = this.assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      label: `cluster-lod-hzb-${entry}`,
      layoutFamilyId: 0,
      bindGroupLayouts: [layout],
    });
    return result.ok ? result.value : undefined;
  }
  private ensure(width: number, height: number) {
    if (this.width !== width || this.height !== height) this.release();
    if (this.buffer) return true;
    const plan = clusterDepthLayout(width, height);
    if (plan.bytes > this.limit) return false;
    this.reduce ??= this.register(CLUSTER_DEPTH_REDUCE, 'reduce', reduceLayout);
    this.partition ??= this.register(CLUSTER_DEPTH_PARTITION, 'partitionCut', partitionLayout);
    if (!this.reduce || !this.partition) return false;
    const result = this.assets.createBuffer({
      size: plan.bytes,
      usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
      label: 'cluster-lod.furthest-depth',
    });
    if (!result.ok) return false;
    this.buffer = result.value;
    this.pyramidBytes = plan.bytes;
    this.width = width;
    this.height = height;
    this.levels = plan.levels;
    return true;
  }

  private prepareReduction(
    res: KernelGraphFrameResources,
    depth: KernelGraphTextureRef,
    buffer: BufferId,
    shader: ShaderProgramId,
  ) {
    for (const level of this.levels) {
      const u = res.writeUniform(level.uniform);
      const set = res.beginBindingSet();
      set.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(set, 1, depth);
      set.bindBuffer(2, buffer);
      this.build.push({
        shader,
        bg: set.finish(),
        x: Math.ceil(level.width / 8),
        y: Math.ceil(level.height / 8),
      });
    }
  }

  prepare(
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    depth: KernelGraphTextureRef,
    historyValid: boolean,
    rows: readonly { item: { readonly objectId?: number | undefined } }[],
  ) {
    const plan = frame.clusterLodMainPlan;
    const camera = frame.camera;
    if (!plan || this.preparationAttempted) return;
    this.preparation = 'bypassed';
    if (camera.viewport || camera.scissor || camera.skipTemporal) return;
    const { width, height } = resolveRenderScaledExtent(
      frame.width,
      frame.height,
      frame.renderScale,
      frame.fixedSceneScale,
    );
    if (!this.ensure(width, height) || !this.buffer || !this.reduce) return;
    this.preparation = 'ready';
    // The controller owns one pyramid across graph variants. A warm velocity
    // history in another graph does not identify the owner of this depth.
    const key = camera.viewHistoryKey ?? 'default';
    const version = camera.historyVersion ?? 0;
    const sameView = this.viewKey === key && this.historyVersion === version;
    this.viewKey = key;
    this.historyVersion = version;
    this.curr.set(camera.viewProj);
    this.prepareReduction(res, depth, this.buffer, this.reduce);
    if (!this.valid || !historyValid || !sameView) return;
    this.prepareStaticBatches(res, plan, rows);
  }

  prepareInstanceDepth(res: KernelGraphFrameResources, entries: readonly StaticDepthEntry[]) {
    if (!this.testing || !this.buffer) return;
    for (const entry of entries) {
      if (!entry.item.instanceDepthBounds || !eligibleDepthStream(entry.item)) continue;
      this.instances ??= new StaticInstanceDepth(this.assets, this.limit);
      this.instances.prepare(
        res,
        entry,
        this.buffer,
        this.width,
        this.height,
        this.prev,
        this.curr,
        this.initial,
        this.retest,
      );
    }
  }

  private prepareStaticBatches(
    res: KernelGraphFrameResources,
    plan: ClusterLodPreparedViewPlan,
    rows: readonly { item: { readonly objectId?: number | undefined } }[],
  ) {
    this.staticIds.clear();
    for (const row of rows)
      if (row.item.objectId !== undefined) this.staticIds.add(row.item.objectId);
    let start = 0;
    for (const b of plan.dispatches) {
      let staticCount = 0;
      this.bytes.fill(0);
      for (let i = 0; i < b.batchSize; i++) {
        const d = plan.draws[start + i];
        if (
          !d ||
          d.drawPairBuffer !== b.drawPairsBuffer ||
          d.selectedDrawByteOffset !== CLUSTER_LOD_DRAW_PAIR_BYTES * i
        ) {
          this.deferred.clear();
          this.initial.length = this.retest.length = this.finish.length = 0;
          return;
        }
        if (this.staticIds.has(d.objectId)) {
          staticCount++;
          const word = 20 + (i >>> 5);
          this.bytes[word] = (this.bytes[word] ?? 0) | (1 << (i & 31));
        }
      }
      start += b.batchSize;
      if (staticCount > 0) {
        if (
          this.prepareBatch(res, plan, b) &&
          b.hierarchyTraverse?.compactReferences &&
          staticCount === b.batchSize
        )
          this.deferred.add(b);
      }
    }
  }
  private prepareBatch(
    res: KernelGraphFrameResources,
    plan: ClusterLodPreparedViewPlan,
    b: ClusterLodBatchDispatchPlan,
  ) {
    const h = b.hierarchyTraverse;
    if (!h || !this.partition || !this.buffer) return false;
    const buffers = [
      this.buffer,
      b.selectParamsBuffer,
      b.asset.clustersBuffer,
      h.visibleRecordsBuffer,
      b.countersBuffer,
      b.drawPairsBuffer,
      b.asset.sourceIndicesBuffer,
      b.outputIndexBuffer,
    ];
    for (const post of [false, true]) {
      this.floats.set(post ? this.curr : this.prev);
      this.bytes.set(
        [
          this.width,
          this.height,
          h.visibleRecordStride,
          Number(post) | (h.compactReferences ? 2 : 0),
        ],
        16,
      );
      const u = res.writeUniform(this.bytes);
      const set = res.beginBindingSet();
      set.bindUniformSlice(0, u.offset, u.length);
      for (const [i, id] of buffers.entries()) set.bindBuffer(i + 1, id);
      const list = post ? this.retest : this.initial;
      list.push({ shader: this.partition, bg: set.finish(), x: b.batchSize, y: 1 });
    }
    const u = res.writeUniform(b.batchUniformBytes);
    const set = res.beginBindingSet();
    set.bindUniformSlice(0, u.offset, u.length);
    set.bindBuffer(1, b.selectParamsBuffer);
    set.bindBuffer(2, b.countersBuffer);
    set.bindBuffer(3, b.drawPairsBuffer);
    this.finish.push({
      shader: plan.finishShaderId,
      bg: set.finish(),
      x: Math.ceil(b.batchSize / 64),
      y: 1,
    });
    return true;
  }
  get preparationAttempted() {
    return this.preparation !== 'idle';
  }
  get ready() {
    return this.preparation === 'ready';
  }
  get testing() {
    return this.initial.length > 0;
  }
  isCandidate(objectId: number): boolean {
    return this.testing && this.staticIds.has(objectId);
  }
  main(pass: KernelGraphComputeEncoder) {
    commands(pass, this.initial);
  }
  post(pass: KernelGraphComputeEncoder) {
    commands(pass, this.build);
    commands(pass, this.retest);
  }
  restore(pass: KernelGraphComputeEncoder) {
    commands(pass, this.finish);
  }
  publish(pass: KernelGraphComputeEncoder) {
    commands(pass, this.build);
    this.written = true;
  }
}
