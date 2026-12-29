// @perf-budget-skip: real modeling_kernel_core.wasm functional verification suite for PR 4b core ops and material slots.
import { validateMeshPayload } from '@forgeax/engine-geometry';
import { loadModeling, modelingScope, type Vec3 } from '@forgeax/engine-modeling';
import type { MeshAsset } from '@forgeax/engine-types';
import { getModelingKernelSolidWasm } from '@forgeax/modeling-kernel/wasm/solid';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

function liveSolids(): number {
  const wasm = getModelingKernelSolidWasm();
  return wasm === undefined ? 0 : wasm.mk_solid_live_count();
}

function makeCurvedHelmetRings(): readonly (readonly Vec3[])[] {
  const layers = [
    { y: 0.0, rx: 0.145, rz: 0.16, zShift: -0.01 },
    { y: 0.08, rx: 0.155, rz: 0.172, zShift: -0.005 },
    { y: 0.16, rx: 0.148, rz: 0.164, zShift: -0.012 },
    { y: 0.22, rx: 0.115, rz: 0.128, zShift: -0.018 },
    { y: 0.255, rx: 0.055, rz: 0.062, zShift: -0.022 },
  ];
  const segments = 20;
  return layers.map(({ y, rx, rz, zShift }) => {
    const ring: Vec3[] = [];
    for (let i = 0; i < segments; i += 1) {
      const a = (2 * Math.PI * i) / segments;
      ring.push([rx * Math.cos(a), y, zShift + rz * Math.sin(a)]);
    }
    return ring;
  });
}

function assertContiguousUsedSlots(mesh: MeshAsset): number[] {
  const used = [...new Set(mesh.submeshes.map((submesh) => submesh.materialSlot))].sort(
    (a, b) => a - b,
  );
  const expected = Array.from({ length: mesh.materialSlots.length }, (_, i) => i);
  expect(used).toEqual(expected);
  expect(validateMeshPayload(mesh)).toBeNull();
  return used;
}

describe('PR 4b core ops: material slots, curved-loft shell, 3D sweep, and inset recess', () => {
  beforeAll(async () => {
    await loadModeling();
  });

  afterEach(() => {
    expect(liveSolids()).toBe(0);
  });

  it('emits exact single materialSlot [{ slotName: "visor" }] with submesh materialSlot === 0', () => {
    modelingScope((m) => {
      const mesh = m
        .box([0.4, 0.2, 0.1], { material: 'visor' })
        .unwrapUvs({ mode: 'box' })
        .toMeshAsset({ key: 'visor' })
        .unwrap();
      expect(mesh.materialSlots).toEqual([{ slotName: 'visor' }]);
      expect(mesh.submeshes.length).toBeGreaterThan(0);
      expect(mesh.submeshes.every((submesh) => submesh.materialSlot === 0)).toBe(true);
      assertContiguousUsedSlots(mesh);

      const overwritten = m
        .box([0.3, 0.3, 0.3])
        .material('hull', 'all')
        .unwrapUvs({ mode: 'box' })
        .toMeshAsset({ key: 'hull' })
        .unwrap();
      expect(overwritten.materialSlots).toEqual([{ slotName: 'hull' }]);
      expect(overwritten.submeshes.every((submesh) => submesh.materialSlot === 0)).toBe(true);
      assertContiguousUsedSlots(overwritten);
    });
  });

  it('emits contiguous used materialSlots only for mixed-material assemblies (no orphan Default)', () => {
    modelingScope((m) => {
      const joined = m.join([
        m.box(0.4, { material: 'armor' }),
        m.cylinder(0.1, 0.5, { at: [0, 0.3, 0], segments: 12, material: 'steel' }),
      ]);
      const mesh = joined.unwrapUvs({ mode: 'box' }).toMeshAsset({ key: 'joined' }).unwrap();
      expect(mesh.materialSlots.map((slot) => slot.slotName)).toEqual(['armor', 'steel']);
      assertContiguousUsedSlots(mesh);
    });
  });

  it('hollows a curved loft via shell(0.012) with open="bottom" and open="front"', () => {
    modelingScope((m) => {
      const rings = makeCurvedHelmetRings();
      const base = m.loft(rings, { capped: true });
      const baseInfo = m.inspect(base).unwrap();
      expect(baseInfo.watertight).toBe(true);
      expect(baseInfo.degenerateCount).toBe(0);
      expect(baseInfo.volume).toBeGreaterThan(0);

      for (const open of ['bottom', 'front'] as const) {
        const hollowed = base.shell({ thickness: 0.012, open });
        expect(hollowed.error, `shell(open=${open}) failed: ${hollowed.error?.message}`).toBe(
          undefined,
        );
        const info = m.inspect(hollowed).unwrap();
        expect(info.watertight, `shell(open=${open}) watertight`).toBe(true);
        expect(info.degenerateCount, `shell(open=${open}) degenerateCount`).toBe(0);
        expect(info.volume, `shell(open=${open}) volume`).toBeGreaterThan(0);
        expect(info.volume, `shell(open=${open}) volume < solid`).toBeLessThan(baseInfo.volume);
        expect(info.faces, `shell(open=${open}) inner cavity faces`).toBeGreaterThan(
          baseInfo.faces,
        );
        const mesh = hollowed
          .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 })
          .toMeshAsset({ key: `shell-${open}` })
          .unwrap();
        expect(validateMeshPayload(mesh)).toBeNull();
      }
    });
  });

  it('sweeps 2D profiles along open and closed 3D paths with watertight output', () => {
    modelingScope((m) => {
      const openPath = m.path(
        [
          [0, 0, 0],
          [0.25, 0.14, 0.18],
          [0.55, 0.04, 0.46],
        ],
        { smooth: true, segments: 6 },
      );
      const openSweep = m.sweep(m.circle(0.04, { segments: 12 }), openPath, { capped: true });
      expect(openSweep.error).toBeUndefined();
      const openInfo = m.inspect(openSweep).unwrap();
      expect(openInfo.watertight).toBe(true);
      expect(openInfo.degenerateCount).toBe(0);
      expect(openInfo.volume).toBeGreaterThan(0);
      expect(
        validateMeshPayload(
          openSweep.unwrapUvs({ mode: 'auto' }).toMeshAsset({ key: 'sweep-open' }).unwrap(),
        ),
      ).toBeNull();

      const closedPath = m.path(
        [
          [0.4, 0, 0],
          [0, 0.08, 0.4],
          [-0.4, 0, 0],
          [0, -0.08, -0.4],
        ],
        { closed: true, smooth: true, segments: 6 },
      );
      const closedSweep = m.sweep(m.rect(0.06, 0.04), closedPath);
      expect(closedSweep.error).toBeUndefined();
      const closedInfo = m.inspect(closedSweep).unwrap();
      expect(closedInfo.watertight).toBe(true);
      expect(closedInfo.degenerateCount).toBe(0);
      expect(closedInfo.volume).toBeGreaterThan(0);
      expect(
        validateMeshPayload(
          closedSweep.unwrapUvs({ mode: 'auto' }).toMeshAsset({ key: 'sweep-closed' }).unwrap(),
        ),
      ).toBeNull();
    });
  });

  it('sweeps open 3D paths with profileScale taper and twistDeg, and enforces closed twist holonomy', () => {
    modelingScope((m) => {
      const strip = m.rect(0.12, 0.03);
      const straight = m.path(
        Array.from({ length: 13 }, (_, i) => [0, 0, (0.6 * i) / 12] as const),
        { closed: false },
      );
      const uniform = m.sweep(strip, straight, { capped: true });
      const taperedTwisted = m.sweep(strip, straight, {
        capped: true,
        profileScale: [1, 0.5],
        twistDeg: 90,
      });
      expect(uniform.error).toBeUndefined();
      expect(taperedTwisted.error).toBeUndefined();

      const uniformInfo = m.inspect(uniform).unwrap();
      const ttInfo = m.inspect(taperedTwisted).unwrap();
      expect(ttInfo.watertight).toBe(true);
      expect(ttInfo.degenerateCount).toBe(0);
      expect(ttInfo.volume).toBeGreaterThan(uniformInfo.volume * 0.35);
      expect(ttInfo.volume).toBeLessThan(uniformInfo.volume * 0.85);
      // At t=0 half-height is 0.015; at t=1 scale=0.5 + twist=90° maps half-width 0.06 -> 0.03 into Y/X.
      expect(Math.min(uniformInfo.bounds.size[0], uniformInfo.bounds.size[1])).toBeLessThan(0.04);
      expect(Math.max(ttInfo.bounds.size[0], ttInfo.bounds.size[1])).toBeGreaterThan(0.1);
      expect(Math.min(ttInfo.bounds.size[0], ttInfo.bounds.size[1])).toBeGreaterThan(0.05);
      expect(
        validateMeshPayload(
          taperedTwisted
            .unwrapUvs({ mode: 'auto' })
            .toMeshAsset({ key: 'sweep-taper-twist' })
            .unwrap(),
        ),
      ).toBeNull();

      const curvedOpen = m.path(
        [
          [0, 0, 0],
          [0.25, 0.14, 0.18],
          [0.55, 0.04, 0.46],
        ],
        { smooth: true, segments: 6 },
      );
      const curvedTt = m.sweep(strip, curvedOpen, {
        capped: true,
        profileScale: [1, 0.5],
        twistDeg: 90,
      });
      expect(curvedTt.error).toBeUndefined();
      const curvedTtInfo = m.inspect(curvedTt).unwrap();
      expect(curvedTtInfo.watertight).toBe(true);
      expect(curvedTtInfo.degenerateCount).toBe(0);
      expect(curvedTtInfo.volume).toBeGreaterThan(0);

      // Closed 3D loop seam-weld + holonomy: twistDeg=360 is valid and watertight; 90 must fail loudly.
      const closedLoop = m.path(
        [
          [0.4, 0, 0],
          [0, 0.08, 0.4],
          [-0.4, 0, 0],
          [0, -0.08, -0.4],
        ],
        { closed: true, smooth: true, segments: 6 },
      );
      const closedTwisted = m.sweep(m.rect(0.06, 0.04), closedLoop, { twistDeg: 360 });
      expect(closedTwisted.error).toBeUndefined();
      const closedTwistedInfo = m.inspect(closedTwisted).unwrap();
      expect(closedTwistedInfo.watertight).toBe(true);
      expect(closedTwistedInfo.degenerateCount).toBe(0);
      expect(closedTwistedInfo.volume).toBeGreaterThan(0);
      expect(
        validateMeshPayload(
          closedTwisted
            .unwrapUvs({ mode: 'auto' })
            .toMeshAsset({ key: 'sweep-closed-twist' })
            .unwrap(),
        ),
      ).toBeNull();

      const badClosedTwist = m.sweep(m.rect(0.06, 0.04), closedLoop, { twistDeg: 90 });
      expect(badClosedTwist.error).toBeDefined();
      expect(badClosedTwist.error?.code).toBe('model-invalid-argument');
    });
  });

  it('recesses front faces via inset(front, { thickness, depth < 0 }) and compacts used materialSlots', () => {
    modelingScope((m) => {
      const solid = m
        .box([0.42, 0.3, 0.36], { material: 'shell' })
        .bevel('all', { width: 0.02, segments: 1 });
      const before = m.inspect(solid).unwrap();
      const recessed = solid.inset('front', {
        thickness: 0.025,
        depth: -0.03,
        material: 'visor',
      });
      expect(recessed.error).toBeUndefined();
      const after = m.inspect(recessed).unwrap();
      expect(after.watertight).toBe(true);
      expect(after.degenerateCount).toBe(0);
      expect(after.volume).toBeLessThan(before.volume);

      const mesh = recessed.unwrapUvs({ mode: 'box' }).toMeshAsset({ key: 'inset-front' }).unwrap();
      expect(mesh.materialSlots.map((slot) => slot.slotName)).toEqual(['shell', 'visor']);
      assertContiguousUsedSlots(mesh);
    });
  });
});
