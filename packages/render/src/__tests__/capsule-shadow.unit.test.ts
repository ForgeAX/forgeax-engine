import {
  CAPSULE_SHADOW_MAX_FRAME_CAPSULES,
  CAPSULE_SHADOW_MAX_PER_TILE,
  CAPSULE_SHADOW_TILE_COUNT_BITS,
  CAPSULE_SHADOW_WORLD_STRIDE,
  CapsuleShadowTileBinner,
  capsuleTileTableWords,
  computeCapsuleConeHalfAngle,
  computeCapsuleReach,
  createCapsuleShadowKernelFeature,
  type KernelAssetApi,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it, vi } from 'vitest';

function makeCameraViewProj(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(fov, aspect, near, far, proj);
  kernelMat4Multiply(proj, view, vp);
  return vp;
}

describe('CapsuleShadowTileBinner', () => {
  // Camera at (0, 1, 6) looking down -Z onto a 160x160 target (10x10 tiles).
  const camPos = [0, 1, 6] as const;
  const vp = makeCameraViewProj(camPos, [0, 1, 0], Math.PI / 3, 1, 0.1, 100);
  const down = [0, -1, 0] as const;

  const packCapsules = (
    specs: readonly { readonly x: number; readonly z: number; readonly count: number }[],
  ) => {
    const total = specs.reduce((s, item) => s + item.count, 0);
    const buf = new Float32Array(total * CAPSULE_SHADOW_WORLD_STRIDE);
    let cursor = 0;
    for (const spec of specs) {
      for (let i = 0; i < spec.count; i++) {
        buf.set(
          [spec.x, 0.5, spec.z, 0.2, spec.x, 1.5, spec.z, 0],
          cursor * CAPSULE_SHADOW_WORLD_STRIDE,
        );
        cursor += 1;
      }
    }
    return { buf, total };
  };

  it('bins a visible capsule into a bounded tile rectangle with its reach', () => {
    const binner = new CapsuleShadowTileBinner();
    const { buf, total } = packCapsules([{ x: 0, z: 0, count: 1 }]);
    const res = binner.bin(buf, total, down, 0, camPos, vp, 160, 160);
    expect(res.tilesX).toBe(10);
    expect(res.tilesY).toBe(10);
    expect(res.coneHalfAngle).toBeCloseTo(computeCapsuleConeHalfAngle(0));
    expect(res.sortedCapsules[7]).toBeCloseTo(computeCapsuleReach(1, 0.2, 1));
    expect(res.stats.capsuleCount).toBe(1);
    expect(res.stats.droppedCapsules).toBe(0);
    expect(res.stats.tileCount).toBeGreaterThan(0);
    expect(res.stats.tileCount).toBeLessThan(100);
    expect(capsuleTileTableWords(160, 160)).toBeGreaterThan(100);
    // The swept volume spans the capsule to the ground below it, so the
    // screen center is covered while the corners are not.
    expect((res.tilesU32[5 * 10 + 5] as number) & ((1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1)).toBe(
      1,
    );
    expect(res.tilesU32[0]).toBe(0);
    expect(res.tilesU32[99]).toBe(0);
  });

  it('drops capsules behind the camera without covering any tiles', () => {
    const binner = new CapsuleShadowTileBinner();
    const { buf, total } = packCapsules([{ x: 0, z: 20, count: 1 }]);
    const res = binner.bin(buf, total, down, 0, camPos, vp, 160, 160);
    expect(res.stats).toEqual({
      capsuleCount: 1,
      droppedCapsules: 0,
      tileCount: 0,
      tileOverflow: 0,
    });
  });

  it('keeps the closest capsules within the frame and per-tile budgets and trims oversized scratch cleanly', () => {
    const binner = new CapsuleShadowTileBinner();
    const { buf, total } = packCapsules([
      { x: 0, z: -40, count: CAPSULE_SHADOW_MAX_FRAME_CAPSULES },
      { x: 0, z: 0, count: CAPSULE_SHADOW_MAX_PER_TILE + 8 },
    ]);
    const res = binner.bin(buf, total, down, 0, camPos, vp, 160, 160);
    expect(res.stats.capsuleCount).toBe(CAPSULE_SHADOW_MAX_FRAME_CAPSULES);
    expect(res.stats.droppedCapsules).toBe(CAPSULE_SHADOW_MAX_PER_TILE + 8);
    expect(res.stats.tileOverflow).toBeGreaterThan(0);
    const header = res.tilesU32[5 * 10 + 5] as number;
    expect(header & ((1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1)).toBe(CAPSULE_SHADOW_MAX_PER_TILE);
    const offset = header >>> CAPSULE_SHADOW_TILE_COUNT_BITS;
    const listed = Array.from(res.tilesU32.subarray(offset, offset + CAPSULE_SHADOW_MAX_PER_TILE));
    // Sorted closest-first, so the full tile lists the near character's capsules.
    expect(listed).toEqual(listed.map((_, index) => index));
    expect(res.sortedCapsules[2]).toBe(0);
    // Oversized order scratch grown for >1024 input capsules shrinks cleanly on trim.
    expect(binner.trimToBaseline()).toBe(true);
    expect(binner.trimToBaseline()).toBe(false);
  });

  it('clamps capsule reach and cone half-angle within physical bounds', () => {
    expect(computeCapsuleReach(100, 5, 0.01)).toBe(8);
    expect(computeCapsuleReach(1, 0.2, 1)).toBeCloseTo(2.1, 6);
    expect(computeCapsuleConeHalfAngle(0)).toBeCloseTo(Math.PI / 180, 6);
    expect(computeCapsuleConeHalfAngle(10)).toBeCloseTo(Math.PI / 6, 6);
  });

  it('creates storage and uniform-fallback CapsuleShadow features cleanly and supports trim/dispose', () => {
    let nextId = 1;
    const destroyedBuffers: number[] = [];
    const destroyedShaders: number[] = [];
    const assets = {
      registerShaderProgram: vi.fn(() => ok(nextId++)),
      destroyShaderProgram: vi.fn((id: number) => destroyedShaders.push(id)),
      createBuffer: vi.fn(() => ok(nextId++)),
      writeBuffer: vi.fn(() => ok(undefined)),
      destroyBuffer: vi.fn((id: number) => destroyedBuffers.push(id)),
    } as unknown as KernelAssetApi;

    const storageFeat = createCapsuleShadowKernelFeature(assets, {
      useUniformFallback: false,
    }).unwrap();
    expect(storageFeat.getLastStats().capsuleCount).toBe(0);
    storageFeat.trim();
    storageFeat.dispose();
    expect(destroyedBuffers.length).toBe(2);
    // 4x MSAA depth shader is strictly lazy (R1-P0-5), so only the 1x shader is registered/destroyed at init.
    expect(destroyedShaders.length).toBe(1);

    const fallbackFeat = createCapsuleShadowKernelFeature(assets, {
      useUniformFallback: true,
    }).unwrap();
    fallbackFeat.trim();
    fallbackFeat.dispose();
    expect(destroyedBuffers.length).toBe(2);
    expect(destroyedShaders.length).toBe(2);
  });
});
