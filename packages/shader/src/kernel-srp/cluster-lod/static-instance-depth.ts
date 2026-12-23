import type { SceneVelocityDrawItem } from '../features/scene-velocity-feature.js';
import type { KernelAssetApi, KernelGraphFrameResources } from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { STATIC_INSTANCE_DEPTH } from './static-instance-depth-wgsl.js';

export interface StaticDepthEntry {
  readonly item: SceneVelocityDrawItem;
  depthPartition?: { buffer: BufferId; offset: number } | undefined;
}

type Dispatch = { shader: ShaderProgramId; bg: BindingSetId; x: number; y: number };
interface Scratch {
  buffer: BufferId;
  size: number;
  offset: number;
}

// One bounded workgroup per stream. Over-budget streams retain their direct draw.
const MAX_ROWS = 4096;
const MAX_BYTES = 4 * 1024 * 1024;
const ROW_BYTES = 128 + 16;
const COMMAND_BYTES = 64;

export function eligibleDepthStream(it: SceneVelocityDrawItem) {
  const n = it.instanceCount ?? 0;
  return (
    n > 1 &&
    n <= MAX_ROWS &&
    it.instanceBuf !== undefined &&
    it.instanceDepthBounds?.length === 6 &&
    it.indexCount > 0 &&
    it.externalIndirectBuf === undefined &&
    !it.useIndirect &&
    !it.customSurfaceVelocity &&
    it.currJointsBuf === undefined &&
    !it.alphaCutoff &&
    !it.forwardOnlyInDeferred &&
    !it.writeVelocity &&
    it.motionValid &&
    !it.hasPixelAnimation &&
    !it.reactive
  );
}

export class StaticInstanceDepth {
  private readonly pool: Scratch[] = [];
  private readonly words = new Uint32Array(32);
  private readonly floats = new Float32Array(this.words.buffer);
  private used = 0;
  private bytes = 0;
  get allocatedBytes() {
    return this.bytes;
  }
  private readonly shader: ShaderProgramId | undefined;

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly maxBufferBytes: number,
  ) {
    const shader = assets.registerShaderProgram({
      code: STATIC_INSTANCE_DEPTH,
      computeEntryPoint: 'partitionDepth',
      label: 'static-depth.partition',
      layoutFamilyId: 0,
      bindGroupLayouts: [
        [
          { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
          { binding: 1, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: 4, buffer: { type: 'storage' } },
        ],
      ],
    });
    this.shader = shader.ok ? shader.value : undefined;
  }
  beginFrame() {
    while (this.pool.length > this.used) {
      const retired = this.pool.pop();
      if (!retired) break;
      this.assets.destroyBuffer(retired.buffer);
      this.bytes -= retired.size;
    }
    this.used = 0;
  }
  dispose() {
    this.used = 0;
    this.beginFrame();
    if (this.shader !== undefined) this.assets.destroyShaderProgram(this.shader);
  }
  private acquire(count: number) {
    const offset = count * ROW_BYTES;
    const prev = this.pool[this.used];
    if (prev && prev.size >= offset + COMMAND_BYTES) {
      this.used++;
      prev.offset = offset;
      return prev;
    }
    const size = 2 ** Math.ceil(Math.log2(count)) * ROW_BYTES + COMMAND_BYTES;
    if (size > this.maxBufferBytes || this.bytes + size > MAX_BYTES) return;
    const result = this.assets.createBuffer({
      label: 'static-depth.stream',
      usage: 0x80 | 0x20 | 0x100 | 0x04,
      size,
    });
    if (!result.ok) return;
    if (prev) {
      this.assets.destroyBuffer(prev.buffer);
      this.bytes -= prev.size;
    }
    const next = { buffer: result.value, size, offset };
    this.bytes += size;
    this.pool[this.used++] = next;
    return next;
  }

  prepare(
    res: KernelGraphFrameResources,
    entry: StaticDepthEntry,
    levels: BufferId,
    width: number,
    height: number,
    prev: Float32Array,
    curr: Float32Array,
    initial: Dispatch[],
    retest: Dispatch[],
  ) {
    const it = entry.item;
    if (this.shader === undefined || it.instanceBuf === undefined || !it.instanceDepthBounds)
      return;
    const count = it.instanceCount ?? 0;
    const scratch = this.acquire(count);
    if (!scratch) return;
    const box = it.instanceDepthBounds;
    this.floats.set(box.subarray(0, 3), 16);
    this.floats.set(box.subarray(3, 6), 20);
    this.words.set([width, height, count, 0, it.indexCount, it.firstIndex ?? 0], 24);
    for (let phase = 0; phase < 2; phase++) {
      this.floats.set(phase ? curr : prev);
      this.words[27] = phase;
      const slice = res.writeUniform(this.words);
      const set = res.beginBindingSet();
      set.bindUniformSlice(0, slice.offset, slice.length);
      set.bindBuffer(1, levels);
      set.bindBuffer(2, it.instanceBuf);
      set.bindBuffer(3, scratch.buffer);
      const list = phase ? retest : initial;
      list.push({ shader: this.shader, bg: set.finish(), x: 1, y: 1 });
    }
    entry.depthPartition = scratch;
  }
}
