import {
  Bone,
  BoxGeometry,
  Matrix4,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  Quaternion,
  SkinnedMesh,
  Vector3,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { DirectTransformCache } from '../direct/direct-transform-cache';

function expectMat4Close(
  actual: ArrayLike<number>,
  expected: ArrayLike<number>,
  eps = 1e-12,
): void {
  for (let i = 0; i < 16; i++) {
    expect(actual[i]).toBeCloseTo(expected[i] as number, -Math.log10(eps));
  }
}

function syncSubtree(
  cache: DirectTransformCache,
  obj: Object3D,
  parent: Object3D | null,
  parentWorldVer: number,
  epoch: number,
): number {
  const dirty = cache.syncNode(obj, parent, parentWorldVer, epoch);
  const myVer = cache.lastWorldVer;
  let dirtyCount = dirty ? 1 : 0;
  for (let i = 0; i < obj.children.length; i++) {
    dirtyCount += syncSubtree(cache, obj.children[i] as Object3D, obj, myVer, epoch);
  }
  return dirtyCount;
}

function cloneHierarchyMatrices(
  root: Object3D,
): Map<Object3D, { local: number[]; world: number[] }> {
  const out = new Map<Object3D, { local: number[]; world: number[] }>();
  const walk = (o: Object3D): void => {
    out.set(o, {
      local: Array.from(o.matrix.elements),
      world: Array.from(o.matrixWorld.elements),
    });
    for (let i = 0; i < o.children.length; i++) {
      walk(o.children[i] as Object3D);
    }
  };
  walk(root);
  return out;
}

describe('DirectTransformCache fused TRS & affine 3x4 fast path', () => {
  it('matches Three.js updateMatrixWorld exactly across a deep animated bone chain with static leaf branches', () => {
    const cache = new DirectTransformCache();
    const root = new Object3D();
    root.position.set(1.5, -2.25, 3.75);
    root.quaternion.setFromAxisAngle(new Vector3(0.3, 0.7, -0.5).normalize(), 0.9);
    root.scale.set(1.1, 0.95, 1.05);

    const bones: Bone[] = [];
    let cursor: Object3D = root;
    for (let i = 0; i < 65; i++) {
      const bone = new Bone();
      bone.position.set(0.1 * (i % 5), 0.25, -0.05 * (i % 3));
      bone.quaternion.setFromAxisAngle(
        new Vector3((i % 3) - 1, 1, ((i + 1) % 3) - 1).normalize(),
        0.07 * (i + 1),
      );
      bone.scale.set(1 + 0.01 * (i % 4), 1 - 0.01 * (i % 3), 1);
      cursor.add(bone);
      bones.push(bone);
      // Branch off every 10th bone to exercise sibling subtrees + static leaf bones
      if (i % 10 === 9) {
        const leaf = new Bone();
        leaf.position.set(0.4, -0.2, 0.15);
        leaf.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.5);
        bone.add(leaf);
        bones.push(leaf);
      }
      cursor = bone;
    }

    // Frame 1: initial full sync
    const dirty1 = syncSubtree(cache, root, null, 0, 1);
    expect(dirty1).toBe(1 + bones.length);
    const actual1 = cloneHierarchyMatrices(root);
    root.updateMatrixWorld(true);
    for (const [node, mats] of actual1) {
      expectMat4Close(mats.local, node.matrix.elements);
      expectMat4Close(mats.world, node.matrixWorld.elements);
    }

    // Frame 2: steady frame -> zero dirty nodes
    expect(syncSubtree(cache, root, null, 0, 2)).toBe(0);

    // Frame 3: animate only even main-chain bones so odd/leaf bones hit parentChanged-only fast path
    for (let i = 0; i < bones.length; i += 2) {
      const b = bones[i] as Bone;
      b.quaternion.multiply(
        new Quaternion().setFromAxisAngle(new Vector3(1, 0.4, -0.2).normalize(), 0.13),
      );
      b.position.x += 0.05;
    }
    const dirty3 = syncSubtree(cache, root, null, 0, 3);
    expect(dirty3).toBe(bones.length);
    const actual3 = cloneHierarchyMatrices(root);
    root.updateMatrixWorld(true);
    for (const [node, mats] of actual3) {
      expectMat4Close(mats.local, node.matrix.elements);
      expectMat4Close(mats.world, node.matrixWorld.elements);
    }
  });

  it('matches Three.js exactly for negative/mirrored and non-uniform scales', () => {
    const cache = new DirectTransformCache();
    const parent = new Object3D();
    parent.position.set(-4, 2, 1.5);
    parent.quaternion.setFromAxisAngle(new Vector3(1, 2, 3).normalize(), 1.23);
    parent.scale.set(-1, 2.5, -0.75);

    const child = new Object3D();
    child.position.set(0.5, -1.25, 3.0);
    child.quaternion.setFromAxisAngle(new Vector3(0, -1, 1).normalize(), -0.87);
    child.scale.set(-0.5, -1.5, 2.0);
    parent.add(child);

    expect(syncSubtree(cache, parent, null, 0, 1)).toBe(2);
    const actual = cloneHierarchyMatrices(parent);
    parent.updateMatrixWorld(true);
    for (const [node, mats] of actual) {
      expectMat4Close(mats.local, node.matrix.elements);
      expectMat4Close(mats.world, node.matrixWorld.elements);
    }
  });

  it('falls back to full 4x4 multiplyMatrices when parent matrixWorld is non-affine', () => {
    const cache = new DirectTransformCache();
    const parent = new Object3D();
    parent.matrixAutoUpdate = false;
    parent.matrix.set(
      1.2,
      0.3,
      -0.1,
      2.0,
      -0.2,
      0.9,
      0.4,
      -1.5,
      0.5,
      -0.3,
      1.1,
      3.0,
      0.1,
      -0.2,
      0.3,
      1.5,
    );

    const childAuto = new Object3D();
    childAuto.position.set(2, -3, 4);
    childAuto.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.75);
    childAuto.scale.set(1.5, 0.5, 2);
    parent.add(childAuto);

    const childManual = new Object3D();
    childManual.matrixAutoUpdate = false;
    childManual.matrix.set(1, 0.2, 0, 1, 0, 1, -0.1, 2, 0.1, 0, 1, 3, 0.05, 0, -0.02, 1.2);
    parent.add(childManual);

    expect(syncSubtree(cache, parent, null, 0, 1)).toBe(3);
    const actual1 = cloneHierarchyMatrices(parent);
    parent.updateMatrixWorld(true);
    for (const [node, mats] of actual1) {
      expectMat4Close(mats.local, node.matrix.elements);
      expectMat4Close(mats.world, node.matrixWorld.elements);
    }

    // Mutate only parent non-affine matrix so childAuto takes parentChanged-only path under non-affine parent
    parent.matrix.elements[15] = 2.0;
    parent.matrix.elements[3] = -0.25;
    expect(syncSubtree(cache, parent, null, 0, 2)).toBe(3);
    const actual2 = cloneHierarchyMatrices(parent);
    parent.updateMatrixWorld(true);
    for (const [node, mats] of actual2) {
      expectMat4Close(mats.local, node.matrix.elements);
      expectMat4Close(mats.world, node.matrixWorld.elements);
    }
  });

  it('propagates parent-child dirty state, reparenting, and matrixWorldNeedsUpdate cleanly', () => {
    const cache = new DirectTransformCache();
    const rootA = new Object3D();
    const rootB = new Object3D();
    rootB.position.set(10, 0, 0);
    const mid = new Object3D();
    mid.position.set(1, 2, 3);
    const leaf = new Object3D();
    leaf.position.set(0, 5, 0);
    rootA.add(mid);
    mid.add(leaf);

    expect(syncSubtree(cache, rootA, null, 0, 1)).toBe(3);
    expect(syncSubtree(cache, rootB, null, 0, 1)).toBe(1);
    expect(syncSubtree(cache, rootA, null, 0, 2)).toBe(0);

    // Move only mid -> rootA stays clean, mid + leaf update
    mid.position.set(2, 2, 3);
    expect(syncSubtree(cache, rootA, null, 0, 3)).toBe(2);
    expect(leaf.matrixWorld.elements[12]).toBeCloseTo(2, 12);
    expect(leaf.matrixWorld.elements[13]).toBeCloseTo(7, 12);

    // Reparent mid under rootB without changing mid TRS -> dirty due to parentId change
    rootB.add(mid);
    expect(syncSubtree(cache, rootB, null, 0, 4)).toBe(2);
    expect(leaf.matrixWorld.elements[12]).toBeCloseTo(12, 12);

    // Force local recompose via matrixWorldNeedsUpdate
    leaf.matrix.elements[12] = 999;
    leaf.matrixWorldNeedsUpdate = true;
    expect(syncSubtree(cache, rootB, null, 0, 5)).toBe(1);
    expect(leaf.matrix.elements[12]).toBeCloseTo(0, 12);
    expect(leaf.matrixWorld.elements[12]).toBeCloseTo(12, 12);
  });

  it('falls back to original updateMatrix for custom overrides and Three.js pivot', () => {
    const cache = new DirectTransformCache();
    const parent = new Object3D();
    parent.position.set(3, 4, 5);

    class CustomMatrixNode extends Object3D {
      calls = 0;
      override updateMatrix(): void {
        this.calls += 1;
        this.matrix.makeTranslation(this.position.x + 100, this.position.y, this.position.z);
        this.matrixWorldNeedsUpdate = true;
      }
    }

    const custom = new CustomMatrixNode();
    custom.position.set(1, 2, 3);
    parent.add(custom);

    const instanceOverride = new Object3D();
    const overrideSpy = vi.fn(() => {
      instanceOverride.matrix.makeTranslation(0, 50, 0);
      instanceOverride.matrixWorldNeedsUpdate = true;
    });
    instanceOverride.updateMatrix = overrideSpy;
    parent.add(instanceOverride);

    const pivoted = new Object3D();
    pivoted.position.set(2, 3, 4);
    pivoted.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    (pivoted as Object3D & { pivot: Vector3 | null }).pivot = new Vector3(1, 0, 0);
    parent.add(pivoted);

    expect(syncSubtree(cache, parent, null, 0, 1)).toBe(4);
    expect(custom.calls).toBe(1);
    expect(overrideSpy).toHaveBeenCalledTimes(1);
    expect(custom.matrixWorld.elements[12]).toBeCloseTo(104, 12);
    expect(instanceOverride.matrixWorld.elements[13]).toBeCloseTo(54, 12);

    const pivotedActual = Array.from(pivoted.matrixWorld.elements);
    parent.updateMatrixWorld(true);
    expectMat4Close(pivotedActual, pivoted.matrixWorld.elements);

    // Parent move must also re-invoke custom updateMatrix
    const customCallsBefore = custom.calls;
    const overrideCallsBefore = overrideSpy.mock.calls.length;
    parent.position.set(13, 4, 5);
    expect(syncSubtree(cache, parent, null, 0, 2)).toBe(4);
    expect(custom.calls).toBe(customCallsBefore + 1);
    expect(overrideSpy).toHaveBeenCalledTimes(overrideCallsBefore + 1);
    expect(custom.matrixWorld.elements[12]).toBeCloseTo(114, 12);
  });

  it('preserves matrixAutoUpdate=false manualLocal updates and transitions without fast-path corruption', () => {
    const cache = new DirectTransformCache();
    const parent = new Object3D();
    parent.position.set(1, 2, 3);
    const manual = new Object3D();
    manual.matrixAutoUpdate = false;
    manual.matrix.makeTranslation(4, 5, 6);
    parent.add(manual);

    expect(syncSubtree(cache, parent, null, 0, 1)).toBe(2);
    expect(manual.matrixWorld.elements[12]).toBeCloseTo(5, 12);
    expect(manual.matrixWorld.elements[13]).toBeCloseTo(7, 12);
    expect(manual.matrixWorld.elements[14]).toBeCloseTo(9, 12);

    // Steady frame: no recomputation
    expect(syncSubtree(cache, parent, null, 0, 2)).toBe(0);

    // Direct manual matrix edit detected
    manual.matrix.makeTranslation(-2, 0, 8);
    expect(syncSubtree(cache, parent, null, 0, 3)).toBe(1);
    expect(manual.matrixWorld.elements[12]).toBeCloseTo(-1, 12);
    expect(manual.matrixWorld.elements[14]).toBeCloseTo(11, 12);

    // Transition manual -> autoUpdate -> manual
    manual.matrixAutoUpdate = true;
    manual.position.set(10, 0, 0);
    expect(syncSubtree(cache, parent, null, 0, 4)).toBe(1);
    expect(manual.matrixWorld.elements[12]).toBeCloseTo(11, 12);
    expect(syncSubtree(cache, parent, null, 0, 5)).toBe(0);

    manual.matrixAutoUpdate = false;
    manual.matrix.makeTranslation(20, 0, 0);
    expect(syncSubtree(cache, parent, null, 0, 6)).toBe(1);
    expect(manual.matrixWorld.elements[12]).toBeCloseTo(21, 12);
  });

  it('updates Camera.matrixWorldInverse and SkinnedMesh.bindMatrixInverse for attached and detached modes', () => {
    const cache = new DirectTransformCache();
    const cam = new PerspectiveCamera(60, 1.5, 0.1, 100);
    cam.position.set(4, 5, 6);
    cam.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.6);

    const attached = new SkinnedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    attached.bindMode = 'attached';
    attached.position.set(-2, 3, 1);
    attached.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), 0.4);

    const detached = new SkinnedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    detached.bindMode = 'detached';
    detached.position.set(10, 20, 30);
    detached.bindMatrix.makeTranslation(1, -2, 3);

    expect(cache.syncNode(cam, null, 0, 1)).toBe(true);
    expect(cache.syncNode(attached, null, 0, 1)).toBe(true);
    expect(cache.syncNode(detached, null, 0, 1)).toBe(true);

    const expectedCamInv = new Matrix4().copy(cam.matrixWorld).invert();
    const expectedAttachedInv = new Matrix4().copy(attached.matrixWorld).invert();
    const expectedDetachedInv = new Matrix4().copy(detached.bindMatrix).invert();

    expectMat4Close(cam.matrixWorldInverse.elements, expectedCamInv.elements);
    expectMat4Close(attached.bindMatrixInverse.elements, expectedAttachedInv.elements);
    expectMat4Close(detached.bindMatrixInverse.elements, expectedDetachedInv.elements);
  });
});
