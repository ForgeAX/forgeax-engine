import { describe, expect, it } from 'vitest';
import { InstanceBatcher } from '../index';

describe('InstanceBatcher', () => {
  it('packs local TRS in insertion order and omits the color channel until needed', () => {
    const batch = new InstanceBatcher();
    expect(batch.build()).toEqual({ transforms: new Float32Array() });
    const pos: [number, number, number] = [1, 2, 3];
    expect(batch.add({ pos, quat: [0, 0, 0, 2], scale: [2, 3, 4] }).unwrap()).toBe(batch);
    pos[0] = 9;
    batch.add({ pos, euler: [0, 0, Math.PI / 2], scale: 2 }).unwrap();
    const data = batch.build();
    expect(data).not.toHaveProperty('colors');
    expect(data.transforms).toBeInstanceOf(Float32Array);
    expect(data.transforms).toHaveLength(32);
    expect([...data.transforms.slice(0, 16)]).toEqual([
      2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 1, 2, 3, 1,
    ]);
    expect(data.transforms[17]).toBeCloseTo(2);
    expect(data.transforms[20]).toBeCloseTo(-2);
    expect(data.transforms[28]).toBe(9);
  });

  it('places a centered unit mesh along the selected axis, including antiparallel spans', () => {
    const batch = new InstanceBatcher();
    batch.addBetween([1, 4, 3], [1, -2, 3], { radiusScale: [2, 3] }).unwrap();
    batch.addBetween([0, 0, 0], [0, 3, 4], { axis: 'x' }).unwrap();
    const { transforms: m } = batch.build();
    expect([...m.slice(12, 15)]).toEqual([1, 1, 3]);
    expect(m[5]).toBeCloseTo(-6);
    expect(Math.hypot(...m.slice(0, 3))).toBeCloseTo(2);
    expect(Math.hypot(...m.slice(8, 11))).toBeCloseTo(3);
    expect([...m.slice(28, 31)]).toEqual([0, 1.5, 2]);
    expect(m[16]).toBeCloseTo(0);
    expect(m[17]).toBeCloseTo(3);
    expect(m[18]).toBeCloseTo(4);
  });

  it('backfills white across growth, returns independent snapshots and resets on clear', () => {
    const batch = new InstanceBatcher();
    for (let i = 0; i < 20; i++) batch.add({ pos: [i, 0, 0] }).unwrap();
    batch.addBetween([0, 0, 0], [1, 0, 0], { color: [0.25, 0.5, 2] }).unwrap();
    for (let i = 0; i < 20; i++) batch.add({}).unwrap();
    batch.add({ color: [0, 0, 0] }).unwrap();
    const data = batch.build();
    expect(data.transforms).toHaveLength(42 * 16);
    expect(data.transforms[19 * 16 + 12]).toBe(19);
    const white = new Float32Array(60).fill(1);
    expect(data.colors).toEqual(new Float32Array([...white, 0.25, 0.5, 2, ...white, 0, 0, 0]));
    data.colors?.fill(0);
    data.transforms.fill(0);
    const next = batch.build();
    batch.clear();
    expect(batch.count()).toBe(0);
    batch.add({ pos: [12, 3, 4] }).unwrap();
    expect(batch.build()).not.toHaveProperty('colors');
    expect(next.transforms[12]).toBe(0);
    expect(next.transforms[0]).toBe(1);
    expect(next.colors?.[60]).toBe(0.25);
  });

  it('rejects invalid input and float32 overflow without changing a partially filled batch', () => {
    const batch = new InstanceBatcher();
    batch.add({ pos: [3, 2, 1] }).unwrap();
    const before = batch.build();
    expect(batch.add({ euler: [0, 0, 0], quat: [0, 0, 0, 1] }).ok).toBe(false);
    expect(batch.add({ scale: 0 }).ok).toBe(false);
    expect(batch.add({ pos: [1e45, 0, 0] }).ok).toBe(false);
    expect(batch.add({ color: [0, Number.NaN, 0] }).ok).toBe(false);
    expect(batch.addBetween([0, 1, 0], [0, 1, 0]).ok).toBe(false);
    expect(batch.addBetween([0, 1, 0], [0, 0, 0], { color: [0, 0, 1e40] }).ok).toBe(false);
    expect(batch.count()).toBe(1);
    expect(batch.build()).toEqual(before);
  });
});
