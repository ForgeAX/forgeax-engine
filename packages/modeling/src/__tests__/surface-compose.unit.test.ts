import { readFileSync } from 'node:fs';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  liveRustImageCount,
  liveRustMeshCount,
  liveRustSurfaceCount,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';
import { beforeAll, describe, expect, it } from 'vitest';
import { model } from '../model';
import { sel } from '../selectors';
import { composeSurface } from '../surface-kernel';

function crate() {
  const m = model({});
  m.box({ size: [2, 1, 2], center: [0, 0.5, 0], material: 'body' });
  m.attributes(sel.facing('+y', 10), { material: 'lid' });
  m.attributes(sel.edges.dihedral('>', 45), { seam: true });
  m.uv.unwrap({ seams: 'marked' });
  m.uv.pack({ resolution: 128, padding: 4 });
  return m;
}

const leaks = () => liveRustImageCount() + liveRustSurfaceCount() + liveRustMeshCount();

describe('composeSurface', () => {
  beforeAll(() => {
    initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
  });

  it('bakes one slot, masks in object space and exports mipped textures without leaking', () => {
    const m = crate();
    const before = leaks();
    const result = composeSurface((s) => {
      const lid = s.bake(m, { size: 64, slots: ['lid'], padding: 0 });
      const whole = s.bake(m, { size: 64, padding: 0 });
      const up = lid.worldNormal.along([0, 1, 0]).range(0.5, 1);
      const patches = lid.position.fbm({ frequency: 3, seed: 5 }).range(0.4, 0.6);
      const textures = s
        .stack(64)
        .layer({ color: [0.1, 0.2, 0.5], roughness: 0.5 })
        .layer({ color: [0.4, 0.15, 0.05], roughness: 0.9, mask: patches.times(up), height: 0.6 })
        .occlusion(lid.ao)
        .baseNormal(lid.normal)
        .textures();
      const lidMask = s.slotMask(m, { size: 64, slot: 'lid', padding: 0 }).values();
      const halved = lid.ao.remap(0, 1, 0, 0.5).values();
      return {
        lidMask,
        halved,
        textures,
        lidCovered: lid.coveredTexels,
        wholeCovered: whole.coveredTexels,
        up: up.values(),
        height: lid.position.along([0, 1, 0]).values(),
        patches: patches.values(),
      };
    });
    expect(leaks()).toBe(before);
    if (!result.ok) throw result.error;
    const v = result.value;
    expect(v.lidCovered).toBeGreaterThan(0);
    expect(v.lidCovered * 3).toBeLessThan(v.wholeCovered);
    let covered = 0;
    let rusted = 0;
    for (let i = 0; i < v.height.length; i++) {
      if (v.height[i] === 0) continue;
      covered++;
      expect(v.height[i]).toBeCloseTo(1, 5);
      expect(v.up[i]).toBe(1);
      if ((v.patches[i] as number) > 0.5) rusted++;
    }
    expect(covered).toBe(v.lidCovered);
    expect(v.lidMask.reduce((n, x) => n + x, 0)).toBe(v.lidCovered);
    expect(Math.max(...v.halved)).toBeLessThanOrEqual(0.5);
    expect(rusted).toBeGreaterThan(0);
    expect(rusted).toBeLessThan(covered);
    expect(v.textures.baseColor.format).toBe('rgba8unorm-srgb');
    expect(v.textures.baseColor.mips).toEqual({ kind: 'packed', levelCount: 7 });
    expect(v.textures.normal.colorSpace).toBe('linear');
    expect(v.textures.orm.data.length).toBe(v.textures.baseColor.data.length);
    expect(v.textures.emissive).toBeUndefined();
  });

  it('bakes occlusion at a smaller size and resamples it to the map size', () => {
    const m = crate();
    const before = leaks();
    const result = composeSurface((s) => {
      const full = s.bake(m, { size: 64 });
      const coarse = s.bake(m, { size: 64, ao: { size: 32 } });
      return {
        size: [coarse.ao.width, coarse.ao.height, coarse.curvature.width],
        full: full.ao.values(),
        coarse: coarse.ao.values(),
      };
    });
    expect(leaks()).toBe(before);
    if (!result.ok) throw result.error;
    expect(result.value.size).toEqual([64, 64, 64]);
    const mean = (v: Float32Array) => v.reduce((n, x) => n + x, 0) / v.length;
    expect(Math.abs(mean(result.value.full) - mean(result.value.coarse))).toBeLessThan(0.05);
  });

  it('returns the first failing step as its error and releases what it made', () => {
    const m = crate();
    const before = leaks();
    const unknown = composeSurface(
      (s) => s.bake(m, { size: 32, slots: ['missing'] }).coveredTexels,
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('model-invalid-argument');
      expect(unknown.error.detail).toMatchObject({
        slot: 'missing',
        slots: ['Default', 'body', 'lid'],
      });
    }
    const mismatch = composeSurface((s) => {
      const baked = s.bake(m, { size: 32 });
      return s
        .stack(64)
        .layer({ color: [1, 1, 1], roughness: 1, mask: baked.ao })
        .textures();
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe('model-invalid-argument');
    const single = composeSurface((s) => s.bake(m, { size: 32 }).ao.fbm({ frequency: 1 }).values());
    expect(single.ok).toBe(false);
    expect(leaks()).toBe(before);
  });

  // Round 37 (vault pump atlas): a 2048 stack naming more images than the kernel's 4 GB address
  // space aborted the kernel, and disposing after the abort threw a raw `unreachable`.
  it('holds only the images a later step reads, so a stack naming more than 4 GB completes', () => {
    const m = crate();
    const before = leaks();
    const kernelBytes = () => getModelingKernelWasm()?.memory.buffer.byteLength ?? 0;
    const result = composeSurface((s) => {
      const baked = s.bake(m, { size: 2048, ao: { size: 32, samples: 4 }, padding: 0 });
      let position = baked.position;
      // 96 named 3-channel 2048 images: 4.5 GB if each stayed alive until the call returns.
      for (let i = 0; i < 96; i++) position = position.remap(-2, 2, -2, 2);
      const mask = position.along([0, 1, 0]).range(0, 1);
      return s
        .stack(2048)
        .layer({ color: [0.4, 0.1, 0.05], roughness: 0.8, mask })
        .textures();
    });
    if (!result.ok) throw result.error;
    expect(result.value.baseColor.format).toBe('rgba8unorm-srgb');
    expect(kernelBytes()).toBeLessThan(2 ** 30);
    expect(leaks()).toBe(before);
  });

  it('refuses a composition whose live images exceed the budget before allocating them', () => {
    const m = crate();
    const before = leaks();
    const kernelBytes = () => getModelingKernelWasm()?.memory.buffer.byteLength ?? 0;
    const grown = kernelBytes();
    const result = composeSurface((s) => {
      const baked = s.bake(m, { size: 2048, ao: { size: 32, samples: 4 }, padding: 0 });
      // Every leaf is read again by a later layer, so all of them are alive at once.
      const leaves = Array.from({ length: 220 }, (_, i) => baked.curvature.remap(0, 1, 0, i / 220));
      const stack = s.stack(2048);
      stack.layer({ color: [0, 0, 0], roughness: 1, mask: leaves.reduce((a, b) => a.max(b)) });
      for (const leaf of leaves) stack.layer({ color: [1, 1, 1], roughness: 0.5, mask: leaf });
      return stack.textures();
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('model-work-budget');
    expect(result.error.detail).toMatchObject({
      layer: 0,
      budgetMegabytes: 3072,
    });
    expect(['remap', 'blend max']).toContain(result.error.detail?.operation);
    expect(result.error.detail?.liveMegabytes as number).toBeGreaterThan(3072);
    expect(kernelBytes()).toBe(grown);
    expect(leaks()).toBe(before);
    const next = composeSurface((s) =>
      s
        .stack(16)
        .layer({ color: [1, 1, 1], roughness: 0.5 })
        .textures(),
    );
    expect(next.ok).toBe(true);
  });

  it('computes a recipe chain deeper than the call stack', () => {
    const result = composeSurface((s) => {
      let image = s.fbm({ width: 4, height: 4, seed: 3 });
      for (let i = 0; i < 20_000; i++) image = image.invert();
      return image.values();
    });
    if (!result.ok) throw result.error;
    expect(result.value.length).toBe(16);
  });

  it('names the step and slot a failure happened in', () => {
    const m = crate();
    const result = composeSurface((s) => {
      const lid = s.slotMask(m, { size: 32, slot: 'lid' });
      const missing = s.slotMask(m, { size: 32, slot: 'missing' });
      return s
        .stack(32)
        .layer({ color: [1, 1, 1], roughness: 1, mask: lid })
        .layer({ color: [0, 0, 0], roughness: 1, mask: lid.times(missing) })
        .textures();
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('model-invalid-argument');
      expect(result.error.detail).toMatchObject({
        operation: 'slotMask',
        slot: 'missing',
        layer: 1,
      });
    }
  });

  it('lets an exception that is not a composition failure through', () => {
    const before = leaks();
    expect(() =>
      composeSurface((s) => {
        s.stack(16);
        throw new Error('author bug');
      }),
    ).toThrow('author bug');
    expect(leaks()).toBe(before);
  });
});
