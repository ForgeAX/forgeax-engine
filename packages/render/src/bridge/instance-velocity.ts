import {
  type BufferId,
  kernelMat4Multiply,
  type SceneVelocityDrawItem,
  type SkinVelBufferApi,
  testLocalAabbAgainstFrustumCpu,
} from '@forgeax/engine-render-kernel';

const IDENTITY = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const VERTEX_COPY_DST = 0x20 | 0x08;

interface MemberPose {
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  moved: boolean;
}

interface Stream {
  poses?: MemberPose[];
  visible?: VisiblePairs;
  readonly mesh: SceneVelocityDrawItem['meshId'];
  readonly pairs: Float32Array;
  buffer?: BufferId;
  storage?: boolean;
  owner: SkinVelBufferApi | undefined;
  readonly bytes: Uint8Array;
  // Which half of each pair holds the last submitted transform.
  historyOffset: 0 | 16 | undefined;
  prepared: boolean;
  /** True when CPU pairs advanced while GPU upload was deferred (e.g. stationary movingOnly spawn). */
  gpuDirty: boolean;
  /** True when the most recent prepare observed per-instance motion (`curr !== prev`). */
  lastMoved: boolean;
}

// Never compact the history itself. A hidden member can re-enter at a different draw index.
class VisiblePairs {
  readonly pairs: Float32Array;
  readonly bytes: Uint8Array;
  count = 0;
  changed = true;

  constructor(length: number) {
    this.pairs = new Float32Array(length);
    this.bytes = new Uint8Array(this.pairs.buffer);
  }

  update(source: Float32Array, box: Float32Array, planes: Float32Array): void {
    let dst = 0;
    for (let src = 0; src < source.length; src += 32) {
      if (
        !testLocalAabbAgainstFrustumCpu(
          box[0] as number,
          box[1] as number,
          box[2] as number,
          box[3] as number,
          box[4] as number,
          box[5] as number,
          source,
          src,
          planes,
        )
      )
        continue;
      for (let j = 0; j < 32; j++, dst++) {
        const value = source[src + j] as number;
        this.changed ||= this.pairs[dst] !== value;
        this.pairs[dst] = value;
      }
    }
    this.count = dst / 32;
  }
}

function shouldSkipStaticInstanceUpload(
  item: SceneVelocityDrawItem,
  skipStaticUpload: boolean,
  isSettleFrame: boolean,
): boolean {
  return (
    skipStaticUpload &&
    !isSettleFrame &&
    !item.writeVelocity &&
    item.motionValid &&
    item.reactive <= 0 &&
    item.hasPixelAnimation !== true
  );
}

/** Slot 1 consumes pairs of current and previous matrices in source ordinal order.
 * Spatial buckets may change with motion and are not temporal identities. */
export class InstanceVelocity {
  private readonly streams = new Map<number, Stream>();
  private readonly local = new Float32Array(16);
  private readonly world = new Float32Array(16);

  remove(entity: number): void {
    const state = this.streams.get(entity);
    if (state?.buffer !== undefined) state.owner?.destroyBuffer(state.buffer);
    this.streams.delete(entity);
  }

  clear(): void {
    for (const entity of this.streams.keys()) this.remove(entity);
  }

  didLastPrepareMove(entity: number): boolean {
    return this.streams.get(entity)?.lastMoved === true;
  }

  finish(submitted: boolean, isRetained?: (entity: number) => boolean): void {
    for (const [entity, state] of this.streams) {
      if (!state.prepared) {
        // Only a submitted collection can retire missing members. Retained stationary
        // instanced entities keep their history without per-frame re-preparation.
        if (submitted && !isRetained?.(entity)) this.remove(entity);
        continue;
      }
      if (submitted) state.historyOffset = 0;
      state.prepared = false;
      state.lastMoved = false;
    }
  }

  private acquireStream(
    entity: number,
    mesh: Stream['mesh'],
    count: number,
    assets: SkinVelBufferApi | undefined,
  ): Stream {
    let state = this.streams.get(entity);
    if (
      state &&
      (state.mesh !== mesh || state.pairs.length !== count * 32 || state.owner !== assets)
    ) {
      this.remove(entity);
      state = undefined;
    }
    if (!state) {
      const pairs = new Float32Array(count * 32);
      state = {
        mesh,
        pairs,
        bytes: new Uint8Array(pairs.buffer),
        owner: assets,
        historyOffset: undefined,
        prepared: false,
        gpuDirty: false,
        lastMoved: false,
      };
      this.streams.set(entity, state);
    }
    return state;
  }

  /** Cluster selection uses the published scene row, including its world-space rounding.
   * Reuse the history storage without allocating or uploading a second instance stream. */
  prepareRetained(
    entity: number,
    base: SceneVelocityDrawItem,
    count: number,
    readWorld: (ordinal: number) => { world: Float32Array; offset: number } | undefined,
  ): readonly MemberPose[] {
    const state = this.acquireStream(entity, base.meshId, count, undefined);
    const { pairs, historyOffset } = state;
    state.poses ??= Array.from({ length: count }, (_, i) => ({
      currModel: pairs.subarray(i * 32, i * 32 + 16),
      prevModel: pairs.subarray(i * 32 + 16, i * 32 + 32),
      moved: false,
    }));
    const poses = state.poses;
    let anyMoved = false;
    for (let i = 0; i < count; i++) {
      const row = readWorld(i);
      const pose = poses[i];
      if (!row || !pose) continue;
      pose.moved = false;
      for (let j = 0; j < 16; j++) {
        const curr = row.world[row.offset + j] as number;
        const prev =
          historyOffset === undefined ? curr : (pairs[i * 32 + historyOffset + j] as number);
        pose.moved ||= curr !== prev;
        pose.currModel[j] = curr;
        pose.prevModel[j] = prev;
      }
      anyMoved ||= pose.moved;
    }
    if (historyOffset !== undefined) state.historyOffset = 16;
    state.prepared = true;
    state.lastMoved = anyMoved;
    return poses;
  }

  private prepareUpload(
    state: Stream,
    changed: boolean,
    bounds?: Float32Array,
    planes?: Float32Array,
  ): boolean {
    if (bounds && planes) {
      state.visible ??= new VisiblePairs(state.pairs.length);
      state.visible.update(state.pairs, bounds, planes);
      const dirty = state.visible.changed || state.gpuDirty;
      if (state.visible.count > 0) state.visible.changed = false;
      return dirty;
    }
    if (!state.visible) return changed || state.gpuDirty;
    delete state.visible;
    return true;
  }

  private uploadStream(state: Stream, assets: SkinVelBufferApi, dirty: boolean, storage: boolean) {
    const bytes = state.visible?.bytes ?? state.bytes;
    if (storage && !state.storage) {
      // Upgrade only after allocation succeeds. Never invalidate the old direct
      // vertex stream or its source-ordinal pose history on a failed upgrade.
      const next = assets.createBuffer(
        { label: 'velocity.instances', usage: VERTEX_COPY_DST | 0x80, size: bytes.byteLength },
        bytes,
      );
      if (next.ok) {
        if (state.buffer !== undefined) assets.destroyBuffer(state.buffer);
        state.buffer = next.value;
        state.storage = true;
        state.gpuDirty = false;
        return;
      }
    }
    if (state.buffer === undefined) {
      const created = assets.createBuffer(
        { label: 'velocity.instances', usage: VERTEX_COPY_DST, size: bytes.byteLength },
        bytes,
      );
      if (created.ok) {
        state.buffer = created.value;
        state.gpuDirty = false;
      }
    } else if (dirty) {
      if (assets.writeBuffer(state.buffer, 0, bytes).ok) {
        state.gpuDirty = false;
      } else {
        assets.destroyBuffer(state.buffer);
        delete state.buffer;
        delete state.storage;
        state.gpuDirty = true;
      }
    }
  }

  private stepInstancePairs(
    state: Stream,
    baseCurrModel: Float32Array,
    transforms: ArrayLike<number>,
    count: number,
  ): { readonly changed: boolean; readonly moved: boolean } {
    const { pairs, historyOffset } = state;
    let changed = false;
    let moved = false;
    for (let i = 0; i < count; i++) {
      const offset = i * 32;
      for (let j = 0; j < 16; j++) this.local[j] = transforms[i * 16 + j] as number;
      kernelMat4Multiply(baseCurrModel, this.local, this.world);
      for (let j = 0; j < 16; j++) {
        const curr = this.world[j] as number;
        const prev =
          historyOffset === undefined ? curr : (pairs[offset + historyOffset + j] as number);
        changed ||= curr !== pairs[offset + j] || prev !== pairs[offset + 16 + j];
        moved ||= curr !== prev;
        pairs[offset + j] = curr;
        pairs[offset + 16 + j] = prev;
      }
    }
    if (historyOffset !== undefined) state.historyOffset = 16;
    state.prepared = true;
    state.lastMoved = moved;
    if (changed) state.gpuDirty = true;
    return { changed, moved };
  }

  prepare(
    entity: number,
    base: SceneVelocityDrawItem,
    transforms: ArrayLike<number>,
    assets: SkinVelBufferApi | undefined,
    bounds?: Float32Array,
    planes?: Float32Array,
    occludeStaticDepth = false,
    skipStaticUpload = false,
    isSettleFrame = false,
  ): readonly SceneVelocityDrawItem[] {
    const count = Math.floor(transforms.length / 16);
    if (!count) return [];
    const state = this.acquireStream(entity, base.meshId, count, assets);
    const { changed, moved } = this.stepInstancePairs(state, base.currModel, transforms, count);
    const item = { ...base, writeVelocity: base.writeVelocity || moved || isSettleFrame };
    if (shouldSkipStaticInstanceUpload(item, skipStaticUpload, isSettleFrame)) return [];
    if (assets) {
      const dirty = this.prepareUpload(state, changed || state.gpuDirty, bounds, planes);
      if (state.visible?.count === 0) return [];
      this.uploadStream(
        state,
        assets,
        dirty,
        occludeStaticDepth && bounds !== undefined && planes !== undefined,
      );
      if (state.buffer !== undefined) {
        return [
          {
            ...item,
            currModel: IDENTITY,
            prevModel: IDENTITY,
            instanceBuf: state.buffer,
            instanceDepthBounds: occludeStaticDepth && state.storage ? bounds : undefined,
            instanceCount: state.visible?.count ?? count,
          },
        ];
      }
    }
    const { pairs } = state;
    // A backend without the instance stream must still draw every member.
    return Array.from({ length: count }, (_, i) => ({
      ...item,
      currModel: pairs.subarray(i * 32, i * 32 + 16),
      prevModel: pairs.subarray(i * 32 + 16, i * 32 + 32),
    }));
  }
}
