import { World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import { DebugLines, debugLines } from '../debug-lines';

const line = (x: number) => Float32Array.of(x, 0, 0, 1, 0, 0, 1, x, 1, 0, 1, 0, 0, 1);

describe('debug line layers', () => {
  it('keeps named layers until their owner replaces or clears them', () => {
    const world = new World();
    expect(world.hasResource(DebugLines)).toBe(false);
    const layers = debugLines(world);
    expect(debugLines(world)).toBe(layers);
    expect(layers.floatCount).toBe(0);

    layers.replace('a', line(1));
    layers.replace('b', Float32Array.of(...line(2), ...line(3)));
    expect(layers.floatCount).toBe(42);
    const revision = layers.revision;
    const out = new Float32Array(42);
    expect(layers.compose(out)).toBe(42);
    expect([out[0], out[14], out[28]]).toEqual([1, 2, 3]);

    // A partial trailing line is dropped; a shorter replacement shrinks the layer.
    layers.replace('b', Float32Array.of(...line(4), 9, 9, 9), 17);
    expect(layers.floatCount).toBe(28);
    expect(layers.revision).toBeGreaterThan(revision);
    expect(layers.compose(out)).toBe(28);
    expect(out[14]).toBe(4);

    layers.clear('a');
    layers.clear('missing');
    expect(layers.floatCount).toBe(14);
    layers.replace('empty', new Float32Array(0));
    expect(layers.compose(new Float32Array(14))).toBe(14);
  });
});
