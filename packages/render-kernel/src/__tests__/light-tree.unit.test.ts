// The light rows and point-query tree the built kernel uploads, checked against a linear scan.

import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRenderKernel,
  DELTA_FLAG_BASELINE,
  type KernelStandardLightInput,
  SceneDeltaWriter,
} from '../index.js';
import {
  RhiScene4BglState,
  SCENE_LIGHT_STRIDE_BYTES,
  SCENE_LIGHT_TREE_NODE_BYTES,
} from '../rhi-scene-4bgl.js';

const END = 0xffff_ffff;

interface Upload {
  readonly rows: Uint8Array;
  readonly tree: Uint8Array;
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) / 0x0100_0000;
  };
}

function makeLights(count: number, rand: () => number): KernelStandardLightInput[] {
  const lights: KernelStandardLightInput[] = [];
  for (let i = 0; i < count; i++) {
    const base = {
      id: i + 1,
      position: [rand() * 200 - 100, rand() * 20, rand() * 200 - 100] as const,
      color: [1, 1, 1] as const,
      intensity: 1 + i,
    };
    if (i % 17 === 0) {
      lights.push({ ...base, kind: 'directional', direction: [0, -1, 0] });
    } else if (i % 23 === 5) {
      lights.push({ ...base, kind: 'point' });
    } else if (i % 29 === 3) {
      lights.push({
        ...base,
        kind: 'spot',
        direction: [0, -1, 0],
        range: 2 + rand() * 10,
        outerConeCos: 0.5,
        innerConeCos: 0.9,
        decay: 1.5,
        shadowIntensity: 0.25,
        sourceHalfAxis: [0.5, 0, 0],
        sourceRadius: 0.125,
      });
    } else {
      lights.push({ ...base, kind: 'point', range: 2 + rand() * 10 });
    }
  }
  return lights;
}

function walk(tree: Uint8Array, p: readonly [number, number, number]) {
  const dv = new DataView(tree.buffer, tree.byteOffset, tree.byteLength);
  const hits: number[] = [];
  let visited = 0;
  let at = 0;
  while (at !== END) {
    visited++;
    const o = at * SCENE_LIGHT_TREE_NODE_BYTES;
    let inside = true;
    for (let axis = 0; axis < 3; axis++) {
      const v = Math.fround(p[axis] as number);
      if (v < dv.getFloat32(o + axis * 4, true) || v > dv.getFloat32(o + 16 + axis * 4, true)) {
        inside = false;
      }
    }
    const skip = dv.getUint32(o + 12, true);
    const light = dv.getUint32(o + 28, true);
    const next = inside && light === END ? at + 1 : skip;
    if (inside && light !== END) hits.push(light);
    expect(next).toBeGreaterThan(at);
    at = next;
  }
  return { hits, visited };
}

function linear(lights: readonly KernelStandardLightInput[], p: readonly [number, number, number]) {
  const hits: number[] = [];
  lights.forEach((l, i) => {
    const local = (l.kind === 'point' || l.kind === 'spot') && l.range !== undefined;
    if (!local) {
      hits.push(i);
      return;
    }
    const q = l.position ?? [0, 0, 0];
    const r = Math.fround(l.range as number);
    for (let axis = 0; axis < 3; axis++) {
      const c = Math.fround(q[axis] as number);
      const v = Math.fround(p[axis] as number);
      if (v < Math.fround(c - r) || v > Math.fround(c + r)) return;
    }
    hits.push(i);
  });
  return hits;
}

async function uploadFor(lights: readonly KernelStandardLightInput[]): Promise<Upload> {
  const captured: Upload[] = [];
  vi.spyOn(RhiScene4BglState.prototype, 'uploadSceneLights').mockImplementation((rows, tree) => {
    captured.push({ rows: rows.slice(), tree: tree.slice() });
  });
  const adapter = (await nullRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (await createRenderKernel({ device })).unwrap();
  try {
    const writer = new SceneDeltaWriter();
    writer.reset(1, 1, 0, DELTA_FLAG_BASELINE, 0, 1 / 60);
    writer.setLights(lights);
    kernel.commitSceneDelta(writer).unwrap();
  } finally {
    kernel.dispose();
  }
  const last = captured.at(-1);
  if (last === undefined) throw new Error('the kernel did not upload a light table');
  return last;
}

describe('kernel light rows and point-query tree', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uploads one walkable node for an empty light table', async () => {
    const { rows, tree } = await uploadFor([]);
    expect(rows.byteLength).toBe(0);
    expect(tree.byteLength).toBe(SCENE_LIGHT_TREE_NODE_BYTES);
    expect(walk(tree, [0, 0, 0])).toEqual({ hits: [], visited: 1 });
  });

  it.each([1, 2, 47, 48, 49, 257, 1000])('walk equals a linear scan for %i lights', async (n) => {
    const rand = lcg(n * 7919);
    const lights = makeLights(n, rand);
    const { rows, tree } = await uploadFor(lights);
    expect(rows.byteLength).toBe(n * SCENE_LIGHT_STRIDE_BYTES);
    expect(tree.byteLength % SCENE_LIGHT_TREE_NODE_BYTES).toBe(0);
    for (let k = 0; k < 300; k++) {
      const p = [rand() * 220 - 110, rand() * 24 - 2, rand() * 220 - 110] as const;
      const got = walk(tree, p)
        .hits.slice()
        .sort((a, b) => a - b);
      expect(got).toEqual(linear(lights, p));
    }
  });

  it('visits lights without a finite range first, in table order', async () => {
    const lights = makeLights(120, lcg(11));
    const { tree } = await uploadFor(lights);
    const unbounded = linear(lights, [1e6, 1e6, 1e6]);
    expect(unbounded.length).toBeGreaterThan(5);
    expect(walk(tree, [1e6, 1e6, 1e6]).hits).toEqual(unbounded);
    expect(walk(tree, [0, 5, 0]).hits.slice(0, unbounded.length)).toEqual(unbounded);
  });

  it('carries per-light shading parameters in each row for every index', async () => {
    const lights = makeLights(300, lcg(5));
    const { rows } = await uploadFor(lights);
    const dv = new DataView(rows.buffer, rows.byteOffset, rows.byteLength);
    let spots = 0;
    lights.forEach((l, i) => {
      const o = i * SCENE_LIGHT_STRIDE_BYTES;
      expect(dv.getFloat32(o + 28, true)).toBe(l.intensity);
      if (l.kind !== 'spot') {
        expect(dv.getFloat32(o + 68, true)).toBe(2);
        expect(dv.getFloat32(o + 72, true)).toBe(1);
        return;
      }
      spots++;
      expect(dv.getFloat32(o + 64, true)).toBeCloseTo(0.9, 6);
      expect(dv.getFloat32(o + 68, true)).toBe(1.5);
      expect(dv.getFloat32(o + 72, true)).toBe(0.25);
      expect(dv.getFloat32(o + 80, true)).toBe(0.5);
      expect(dv.getFloat32(o + 92, true)).toBe(0.125);
    });
    expect(spots).toBeGreaterThan(6);
    expect(lights.findLastIndex((l) => l.kind === 'spot')).toBeGreaterThan(48);
  });

  it('keeps a sparse grid walk to a small part of the tree', async () => {
    const lights: KernelStandardLightInput[] = [];
    for (let x = 0; x < 32; x++) {
      for (let z = 0; z < 32; z++) {
        lights.push({
          id: x * 32 + z + 1,
          kind: 'point',
          position: [x * 10, 1, z * 10],
          color: [1, 1, 1],
          intensity: 1,
          range: 4,
        });
      }
    }
    const { tree } = await uploadFor(lights);
    const result = walk(tree, [100, 1, 100]);
    expect(result.hits).toEqual([10 * 32 + 10]);
    expect(result.visited).toBeLessThanOrEqual(64);
    expect(tree.byteLength / SCENE_LIGHT_TREE_NODE_BYTES).toBe(2 * 1024 - 1);
  });
});
