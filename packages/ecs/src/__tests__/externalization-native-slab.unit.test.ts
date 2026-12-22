import { describe, expect, it } from 'vitest';
import {
  attachWorldNativeSlabs,
  ECS_INVALID_SLAB_SLOT,
  ECS_SLAB_CHUNK_BYTES,
  EcsNativeSlabSet,
  type EcsSkinBoneBinding,
  getWorldNativeSlabs,
} from '../externalization';
import { World } from '../world';

describe('ECS 4-table universal 128 KiB NativeSlab externalization', () => {
  it('allocates stable append-only 128 KiB chunk views across growth and recycles freed slots', () => {
    const slabs = new EcsNativeSlabSet();
    expect(ECS_SLAB_CHUNK_BYTES).toBe(128 * 1024);

    const slot0 = slabs.ensureEntitySlot(101, 5001);
    const view0 = slabs.localTransforms.view(slot0);
    slabs.writeLocalTrs(slot0, [1, 2, 3], [0, 0, 0, 1], [1, 1, 1]);

    // Grow across multiple 128 KiB chunks and verify slot 0's TypedArray subarray never relocates.
    for (let i = 0; i < 3200; i += 1) {
      slabs.ensureEntitySlot(1000 + i, 6000 + i, slot0);
    }
    expect(slabs.localTransforms.chunkCount).toBeGreaterThan(1);
    expect(slabs.globalTransforms.chunkCount).toBeGreaterThan(1);
    expect(view0[0]).toBe(1);
    expect(view0[1]).toBe(2);
    expect(view0[2]).toBe(3);

    expect(slabs.removeEntity(1000)).toBe(true);
    expect(slabs.slotOfEntity(1000)).toBeUndefined();
  });

  it('attaches to World and flushes dirty LocalTransform, Hierarchy, and BoneMatrices bindings with 0 JS matrix loops', () => {
    const world = new World();
    const slabs = attachWorldNativeSlabs(world);
    expect(getWorldNativeSlabs(world)).toBe(slabs);

    const rootSlot = slabs.ensureEntitySlot(1, 0, ECS_INVALID_SLAB_SLOT);
    const childSlot = slabs.ensureEntitySlot(2, 900, rootSlot);
    slabs.writeLocalTrs(rootSlot, [4, 5, 6], [0, 0, 0, 1], [2, 2, 2]);
    slabs.writeLocalTrs(childSlot, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);

    const ibm = new Float32Array(16);
    ibm[0] = 1;
    ibm[5] = 1;
    ibm[10] = 1;
    ibm[15] = 1;
    slabs.setEntitySkinBindings(2, [
      {
        boneTransformSlot: childSlot,
        rootInvSlot: ECS_INVALID_SLAB_SLOT,
        dstJointIndex: 0,
        invBindMatrix: ibm,
      },
    ]);

    let nodes = 0;
    let trs = 0;
    let skins: readonly EcsSkinBoneBinding[] = [];
    const stats = slabs.flushToKernel({
      slabUpsertNodes(_buf, count) {
        nodes += count;
      },
      slabFreeSlots() {},
      slabSetLocalTrs(_slots, _rows, count) {
        trs += count;
      },
      slabComputeSkinJoints(bindings) {
        skins = bindings;
      },
    });
    expect(stats).toEqual({
      upsertedNodes: 2,
      freedSlots: 0,
      dirtyLocalRows: 2,
      skinJoints: 1,
    });
    expect(nodes).toBe(2);
    expect(trs).toBe(2);
    expect(skins).toHaveLength(1);

    // Steady frame with 0 mutations emits 0 ops.
    const steady = slabs.flushToKernel({
      slabUpsertNodes() {},
      slabFreeSlots() {},
      slabSetLocalTrs() {},
      slabComputeSkinJoints() {},
    });
    expect(steady).toEqual({
      upsertedNodes: 0,
      freedSlots: 0,
      dirtyLocalRows: 0,
      skinJoints: 0,
    });
  });

  it('mirrors the native scene transform bit for bit across a rotated hierarchy', () => {
    const slabs = new EcsNativeSlabSet();
    const root = slabs.ensureEntitySlot(1, 10);
    const child = slabs.ensureEntitySlot(2, 20, root);
    slabs.writeLocalTrs(
      root,
      [-5, 122.10454, 13.359535],
      [0, Math.sin(2.35), 0, Math.cos(2.35)],
      [1.825, 1.825, 1.825],
    );
    slabs.writeLocalTrs(child, [2.874, -1.563, 9.41], [0.2, 0.4, 0.4, 0.8], [0.8, 1.3, 1.2]);
    const published = new Map<number, Float32Array>();
    slabs.flushToKernel(
      {
        slabUpsertNodes() {},
        slabFreeSlots() {},
        slabSetLocalTrs() {},
        slabComputeSkinJoints() {},
      },
      (id, matrix) => published.set(id, matrix.slice()),
    );

    // Round-trip f32 outputs of kernel-core/src/slab.rs compose_trs_mat4 and mul_mat4.
    // A tolerance here hides depth disagreements between draws of the same surface.
    expect(published.get(10)).toEqual(
      new Float32Array([
        -0.022609172, 0, 1.82486, 0, 0, 1.825, 0, 0, -1.82486, 0, -0.022609172, 0, -5, 122.10454,
        13.359535, 1,
      ]),
    );
    expect(published.get(20)).toEqual(
      new Float32Array([
        0.69423485, 1.1680001, 0.53424156, 0, -1.5041753, 1.4234998, -1.1575235, 0, -1.335604, 0,
        1.7355871, 0, -22.236912, 119.25206, 18.39143, 1,
      ]),
    );
  });

  it('unregisters dropped skin joint indices and keeps mirrored slab free lists at zero under churn', () => {
    const slabs = new EcsNativeSlabSet();
    const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    for (let i = 1; i <= 32; i += 1) {
      slabs.ensureEntitySlot(i, i);
      slabs.removeEntity(i);
    }
    expect(slabs.localTransforms.freeSlotCount).toBe(0);
    expect(slabs.boneMatrices.freeSlotCount).toBe(0);

    const b0 = slabs.ensureEntitySlot(100, 0);
    const b1 = slabs.ensureEntitySlot(101, 0);
    slabs.setEntitySkinBindings(-1, [
      {
        boneTransformSlot: b0,
        rootInvSlot: ECS_INVALID_SLAB_SLOT,
        dstJointIndex: 0,
        invBindMatrix: idMat,
      },
      {
        boneTransformSlot: b1,
        rootInvSlot: ECS_INVALID_SLAB_SLOT,
        dstJointIndex: 1,
        invBindMatrix: idMat,
      },
    ]);
    slabs.flushToKernel({
      slabUpsertNodes() {},
      slabFreeSlots() {},
      slabSetLocalTrs() {},
      slabComputeSkinJoints() {},
    });

    // Replace 2-joint binding with 1-joint binding: dstJointIndex=1 must emit ECS_INVALID_SLAB_SLOT unregistration.
    let emitted: readonly import('../externalization/native-slab').EcsSkinBoneBinding[] = [];
    slabs.setEntitySkinBindings(-1, [
      {
        boneTransformSlot: b0,
        rootInvSlot: ECS_INVALID_SLAB_SLOT,
        dstJointIndex: 0,
        invBindMatrix: idMat,
      },
    ]);
    slabs.flushToKernel({
      slabUpsertNodes() {},
      slabFreeSlots() {},
      slabSetLocalTrs() {},
      slabComputeSkinJoints(b) {
        emitted = b;
      },
    });
    expect(
      emitted.some((b) => b.dstJointIndex === 1 && b.boneTransformSlot === ECS_INVALID_SLAB_SLOT),
    ).toBe(true);
    expect(emitted.some((b) => b.dstJointIndex === 0 && b.boneTransformSlot === b0)).toBe(true);
  });
});
