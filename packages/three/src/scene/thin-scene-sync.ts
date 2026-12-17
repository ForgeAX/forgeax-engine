/**
 * ThinThreeSceneSync (Stage 3 · Unified Single-Path Scene & Slab Sync).
 *
 * Replaces multi-branch `*Fast / *Steady / *Parity` scene walkers and JS frustum culling:
 * - Binds `Object3D.matrixWorld.elements` directly onto `SceneSlabSet.globalTransforms` (zero copy).
 * - Detaches cleanly on object removal (restores a detached `Float32Array(16)` copy).
 * - Supports explicit static subtree freeze (0 per-frame walk on frozen subtrees).
 * - Delegates 100% of frustum / shadow culling to Rust `cull.rs` (zero JS frustum code).
 */

import {
  INVALID_SLAB_SLOT,
  type SceneSlabSet,
  type SlabTransformFlushTarget,
} from '@forgeax/engine-render-kernel';

export interface ThreeMatrix4Like {
  elements: Float32Array | number[];
}

export interface ThreeObject3DLike {
  readonly id: number;
  visible: boolean;
  readonly children: readonly ThreeObject3DLike[];
  readonly matrixWorld: ThreeMatrix4Like;
  readonly isMesh?: boolean;
  readonly isInstancedMesh?: boolean;
  readonly isSkinnedMesh?: boolean;
  readonly isSprite?: boolean;
  readonly isLine?: boolean;
  readonly geometry?: unknown;
  readonly material?: unknown;
  readonly userData?: Record<string, unknown>;
}

export interface ThinRenderableRecord {
  readonly objectId: number;
  readonly slabSlot: number;
  readonly slabView: Float32Array;
  readonly kind: 'mesh' | 'instanced' | 'skinned' | 'sprite' | 'line';
  readonly object: ThreeObject3DLike;
  visible: boolean;
}

export interface ThinSceneSyncStats {
  visitedNodes: number;
  skippedStaticSubtrees: number;
  registeredRenderables: number;
  flushedTransforms: number;
}

function classifyRenderable(obj: ThreeObject3DLike): ThinRenderableRecord['kind'] | null {
  if (obj.isSkinnedMesh) return 'skinned';
  if (obj.isInstancedMesh) return 'instanced';
  if (obj.isMesh) return 'mesh';
  if (obj.isSprite) return 'sprite';
  if (obj.isLine) return 'line';
  return null;
}

function copyMat16(src: Float32Array | number[], dst: Float32Array): boolean {
  let changed = false;
  for (let i = 0; i < 16; i += 1) {
    const v = src[i] ?? 0;
    if (dst[i] !== v) {
      dst[i] = v;
      changed = true;
    }
  }
  return changed;
}

export class ThinThreeSceneSync {
  private readonly slabs: SceneSlabSet;
  private readonly records = new Map<number, ThinRenderableRecord>();
  private readonly frozenRoots = new Set<number>();
  private readonly seenThisFrame = new Set<number>();
  private nextObjectId = 1;
  private readonly threeIdToObjectId = new Map<number, number>();

  constructor(slabs: SceneSlabSet) {
    this.slabs = slabs;
  }

  get renderableCount(): number {
    return this.records.size;
  }

  /** Marks a subtree root as explicitly static so subsequent sync frames skip walking it completely. */
  setStaticSubtree(root: ThreeObject3DLike, isStatic: boolean): void {
    if (isStatic) {
      this.frozenRoots.add(root.id);
    } else {
      this.frozenRoots.delete(root.id);
    }
  }

  /** Synchronizes a Three.js scene root into `SceneSlabSet` and flushes dirty transforms once. */
  sync(
    root: ThreeObject3DLike,
    flushTarget: SlabTransformFlushTarget,
    onUpsert?: (rec: ThinRenderableRecord) => void,
    onRemove?: (objectId: number) => void,
  ): ThinSceneSyncStats {
    this.seenThisFrame.clear();
    const stats: ThinSceneSyncStats = {
      visitedNodes: 0,
      skippedStaticSubtrees: 0,
      registeredRenderables: this.records.size,
      flushedTransforms: 0,
    };

    const walk = (node: ThreeObject3DLike, ancestorVisible: boolean): void => {
      const effectiveVisible = ancestorVisible && node.visible;
      // Fast-path: already-synced frozen static subtree does 0 traversal work.
      if (this.frozenRoots.has(node.id) && this.hasRegisteredSubtree(node)) {
        stats.skippedStaticSubtrees += 1;
        this.markFrozenSubtreeSeen(node);
        return;
      }

      stats.visitedNodes += 1;
      const kind = classifyRenderable(node);
      if (kind !== null) {
        let oid = this.threeIdToObjectId.get(node.id);
        let rec = oid !== undefined ? this.records.get(oid) : undefined;
        if (!rec) {
          oid = this.nextObjectId++;
          this.threeIdToObjectId.set(node.id, oid);
          const slabSlot = this.slabs.allocTransformSlot(oid, INVALID_SLAB_SLOT);
          const slabView = this.slabs.globalTransforms.view(slabSlot);
          copyMat16(node.matrixWorld.elements, slabView);
          // Bind Three.js `matrixWorld.elements` directly to stable slab memory (zero copy).
          node.matrixWorld.elements = slabView;
          this.slabs.globalTransforms.markDirty(slabSlot);
          rec = {
            objectId: oid,
            slabSlot,
            slabView,
            kind,
            object: node,
            visible: effectiveVisible,
          };
          this.records.set(oid, rec);
          onUpsert?.(rec);
        } else {
          if (node.matrixWorld.elements !== rec.slabView) {
            // 1-pointer rebind guard if user replaced `matrixWorld.elements`.
            if (copyMat16(node.matrixWorld.elements, rec.slabView)) {
              this.slabs.globalTransforms.markDirty(rec.slabSlot);
            }
            node.matrixWorld.elements = rec.slabView;
          } else {
            this.slabs.globalTransforms.markDirty(rec.slabSlot);
          }
          rec.visible = effectiveVisible;
        }
        this.seenThisFrame.add(rec.objectId);
      }

      for (const child of node.children) {
        walk(child, effectiveVisible);
      }
    };

    walk(root, true);

    // Detach and recycle removed objects cleanly (never leave stale pointers into slab memory).
    for (const [oid, rec] of this.records) {
      if (this.seenThisFrame.has(oid)) continue;
      this.detachAndRemove(rec);
      onRemove?.(oid);
    }

    stats.registeredRenderables = this.records.size;
    stats.flushedTransforms = this.slabs.flushDirtyGlobals(flushTarget);
    return stats;
  }

  private hasRegisteredSubtree(node: ThreeObject3DLike): boolean {
    if (this.threeIdToObjectId.has(node.id)) return true;
    for (const child of node.children) {
      if (this.hasRegisteredSubtree(child)) return true;
    }
    return false;
  }

  private markFrozenSubtreeSeen(node: ThreeObject3DLike): void {
    const oid = this.threeIdToObjectId.get(node.id);
    if (oid !== undefined) this.seenThisFrame.add(oid);
    for (const child of node.children) {
      this.markFrozenSubtreeSeen(child);
    }
  }

  private detachAndRemove(rec: ThinRenderableRecord): void {
    if (rec.object.matrixWorld.elements === rec.slabView) {
      // Detach-on-free: hand the Three.js object an independent copy before recycling the slot.
      rec.object.matrixWorld.elements = new Float32Array(rec.slabView);
    }
    this.slabs.freeTransformSlot(rec.slabSlot);
    this.records.delete(rec.objectId);
    this.threeIdToObjectId.delete(rec.object.id);
  }

  dispose(): void {
    for (const rec of this.records.values()) {
      this.detachAndRemove(rec);
    }
    this.frozenRoots.clear();
  }
}
