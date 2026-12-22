// The light rows and point-query tree the kernel uploads to the device it owns, checked against
// a linear scan.

import { describe, expect, it } from 'vitest';
import {
  DELTA_FLAG_BASELINE,
  type KernelStandardLightInput,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const SCENE_LIGHT_STRIDE_BYTES = 96;
const SCENE_LIGHT_TREE_NODE_BYTES = 32;
const LIGHT_ROWS_LABEL = 'kernel.4bgl.scene-lights';
const LIGHT_TREE_LABEL = 'kernel.4bgl.scene-light-tree';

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

function spotLightAabb(
  center: readonly [number, number, number],
  dirRaw: readonly [number, number, number],
  radius: number,
  cosOuter: number,
): readonly [readonly [number, number, number], readonly [number, number, number]] {
  const lenSq = Math.fround(
    Math.fround(dirRaw[0] * dirRaw[0]) +
      Math.fround(dirRaw[1] * dirRaw[1]) +
      Math.fround(dirRaw[2] * dirRaw[2]),
  );
  if (!(lenSq > 1e-10) || !(cosOuter > 0 && cosOuter <= 1)) {
    return [
      [
        Math.fround(center[0] - radius),
        Math.fround(center[1] - radius),
        Math.fround(center[2] - radius),
      ],
      [
        Math.fround(center[0] + radius),
        Math.fround(center[1] + radius),
        Math.fround(center[2] + radius),
      ],
    ];
  }
  const invLen = Math.fround(1 / Math.fround(Math.sqrt(lenSq)));
  const n = [
    Math.fround(dirRaw[0] * invLen),
    Math.fround(dirRaw[1] * invLen),
    Math.fround(dirRaw[2] * invLen),
  ] as const;
  const sinOuter = Math.fround(
    Math.sqrt(Math.max(0, Math.fround(1 - Math.fround(cosOuter * cosOuter)))),
  );
  const lo: [number, number, number] = [0, 0, 0];
  const hi: [number, number, number] = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    const c = Math.fround(center[a] as number);
    const na = n[a] as number;
    const tip = Math.fround(c + Math.fround(na * radius));
    const disc = Math.fround(
      Math.sqrt(Math.max(0, Math.min(1, Math.fround(1 - Math.fround(na * na))))),
    );
    const baseLo = Math.fround(
      c +
        Math.fround(
          radius * Math.fround(Math.fround(na * cosOuter) - Math.fround(disc * sinOuter)),
        ),
    );
    const baseHi = Math.fround(
      c +
        Math.fround(
          radius * Math.fround(Math.fround(na * cosOuter) + Math.fround(disc * sinOuter)),
        ),
    );
    let axisLo = Math.min(c, tip, baseLo);
    let axisHi = Math.max(c, tip, baseHi);
    if (Math.abs(na) > cosOuter) {
      const e = Math.fround(c + (na < 0 ? -radius : radius));
      axisLo = Math.min(axisLo, e);
      axisHi = Math.max(axisHi, e);
    }
    lo[a] = axisLo;
    hi[a] = axisHi;
  }
  return [lo, hi];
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
    if (l.kind === 'spot') {
      const dir = l.direction ?? [0, -1, 0];
      const cosOuter = Math.fround(l.outerConeCos ?? 0);
      const [lo, hi] = spotLightAabb(
        [Math.fround(q[0]), Math.fround(q[1]), Math.fround(q[2])],
        [Math.fround(dir[0]), Math.fround(dir[1]), Math.fround(dir[2])],
        r,
        cosOuter,
      );
      for (let axis = 0; axis < 3; axis++) {
        const v = Math.fround(p[axis] as number);
        if (v < (lo[axis] as number) || v > (hi[axis] as number)) return;
      }
      hits.push(i);
      return;
    }
    for (let axis = 0; axis < 3; axis++) {
      const c = Math.fround(q[axis] as number);
      const v = Math.fround(p[axis] as number);
      if (v < Math.fround(c - r) || v > Math.fround(c + r)) return;
    }
    hits.push(i);
  });
  return hits;
}

type Wrapped<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Records what reaches the two light buffers. The kernel stages a frame's uploads in one
 * buffer write and copies each range to its destination at the head of the frame.
 */
function observeLightUploads() {
  const labels = new WeakMap<GPUBuffer, string>();
  const staged = new WeakMap<GPUBuffer, Uint8Array>();
  const captured: { rows?: Uint8Array; tree?: Uint8Array } = {};
  const deviceCreated = (device: GPUDevice): void => {
    const target = device as Wrapped<GPUDevice>;
    const createBuffer = device.createBuffer.bind(device);
    target.createBuffer = (descriptor) => {
      const buffer = createBuffer(descriptor);
      labels.set(buffer, descriptor.label ?? '');
      return buffer;
    };
    const queue = device.queue as Wrapped<GPUQueue>;
    const writeBuffer = device.queue.writeBuffer.bind(device.queue);
    queue.writeBuffer = (buffer, offset, data, dataOffset = 0, size) => {
      const bytes =
        data instanceof ArrayBuffer || data instanceof SharedArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (offset === 0) {
        staged.set(
          buffer,
          bytes.slice(dataOffset, size === undefined ? undefined : dataOffset + size),
        );
      }
      writeBuffer(buffer, offset, data, dataOffset, size);
    };
    const createCommandEncoder = device.createCommandEncoder.bind(device);
    target.createCommandEncoder = (descriptor) => {
      const encoder = createCommandEncoder(descriptor);
      const copy = encoder.copyBufferToBuffer.bind(encoder) as (
        source: GPUBuffer,
        sourceOffset: number,
        destination: GPUBuffer,
        destinationOffset: number,
        size: number,
      ) => void;
      (encoder as { copyBufferToBuffer: unknown }).copyBufferToBuffer = (
        source: GPUBuffer,
        sourceOffset: number,
        destination: GPUBuffer,
        destinationOffset: number,
        size: number,
      ) => {
        const label = labels.get(destination);
        const bytes = staged.get(source);
        if (bytes !== undefined && destinationOffset === 0) {
          const range = bytes.slice(sourceOffset, sourceOffset + size);
          if (label === LIGHT_ROWS_LABEL) captured.rows = range;
          if (label === LIGHT_TREE_LABEL) captured.tree = range;
        }
        copy(source, sourceOffset, destination, destinationOffset, size);
      };
      return encoder;
    };
  };
  return { deviceCreated, captured };
}

async function uploadFor(lights: readonly KernelStandardLightInput[]): Promise<Upload> {
  const observed = observeLightUploads();
  const kernel = await createOwnedHeadlessKernel({ deviceCreated: observed.deviceCreated });
  try {
    const delta = kernel.beginSceneDelta();
    delta.reset(1, 1, 0, DELTA_FLAG_BASELINE, 0, 1 / 60);
    delta.setLights(lights);
    kernel.commitSceneDelta(delta).unwrap();
    // Scene tables are uploaded with the frame that first uses them.
    const rec = kernel.beginFrame(1, 8, 8).unwrap();
    const color = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, 8, 8, 1, 1, 1, 0x11);
    rec.beginRenderPass({
      labelId: 1,
      colorAttachments: [{ texture: color, clearColor: [0, 0, 0, 1] }],
    });
    rec.endRenderPass();
    kernel.submitFrame(rec).unwrap();
  } finally {
    kernel.dispose();
  }
  const { rows, tree } = observed.captured;
  if (tree === undefined) throw new Error('the kernel did not upload a light tree');
  // An empty light table uploads no rows.
  return { rows: rows ?? new Uint8Array(0), tree };
}

describe('kernel light rows and point-query tree', () => {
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
