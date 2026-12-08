import { vec3 } from '@forgeax/engine-math';
import type { Buffer, RhiQueue } from '@forgeax/engine-rhi';
import { describe, expect, it } from 'vitest';
import { earthAtmosphere } from '../../__tests__/atmosphere-fixture';
import type { CameraSnapshot } from '../../render-contract';
import {
  materialFogViewOffset,
  PLANAR_REFLECTION_UNIFORM_OFFSET,
  REFLECTION_PROBE_VIEW_SLOT_BASE,
  REFLECTION_PROBE_VIEW_SLOT_COUNT,
  translucentFogComposition,
  translucentViewOffset,
  UNFOGGED_VIEW_UNIFORM_OFFSET,
  VIEW_UNIFORM_BUFFER_SIZE,
  VIEW_UNIFORM_BYTES,
  VIEW_UNIFORM_SLOT_STRIDE,
  writeViewUbo,
} from '../view-ubo';

const add = (srcFactor: GPUBlendFactor, dstFactor: GPUBlendFactor): GPUBlendComponent => ({
  srcFactor,
  dstFactor,
  operation: 'add',
});
const blend = (color: GPUBlendComponent): GPUBlendState => ({ color, alpha: color });
const CAMERA_HEIGHT = 3;

function slotAt(
  writes: readonly { offset: number; floats: Float32Array }[],
  offset: number,
): Float32Array | undefined {
  const write = writes.find(
    (write) =>
      write.offset <= offset &&
      offset + VIEW_UNIFORM_BYTES <= write.offset + write.floats.byteLength,
  );
  if (write === undefined) return undefined;
  const start = (offset - write.offset) / 4;
  return write.floats.subarray(start, start + VIEW_UNIFORM_BYTES / 4);
}

function camera(): CameraSnapshot {
  const world = new Float32Array(16);
  world[0] = 1;
  world[5] = 1;
  world[10] = 1;
  world[15] = 1;
  world[13] = CAMERA_HEIGHT;
  return {
    entityKey: 1,
    historyVersion: 0,
    position: vec3.create(0, CAMERA_HEIGHT, 5),
    world,
    fov: Math.PI / 3,
    aspect: 1,
    near: 0.1,
    far: 100,
    projection: 'perspective',
    orthoLeft: -1,
    orthoRight: 1,
    orthoBottom: -1,
    orthoTop: 1,
    tonemap: 'none',
    exposure: 1,
    whitePoint: 4,
    antialias: 'none',
    bloom: 'off',
    bloomThreshold: 1,
    bloomIntensity: 1,
    bloomSmoothWidth: 0.01,
    bloomRadius: 0,
    clearColor: [0, 0, 0, 1],
  };
}

describe('translucent fog composition', () => {
  it('selects the unfogged native display slot without replacing capture or legacy slots', () => {
    for (const composition of [undefined, 'straight', 'premultiplied', 'additive'] as const) {
      expect(materialFogViewOffset(0, true, false, composition)).toBe(UNFOGGED_VIEW_UNIFORM_OFFSET);
      expect(materialFogViewOffset(0, false, false, composition)).toBe(0);
      expect(
        materialFogViewOffset(PLANAR_REFLECTION_UNIFORM_OFFSET, true, false, composition),
      ).toBe(PLANAR_REFLECTION_UNIFORM_OFFSET);
    }
    expect(materialFogViewOffset(0, true, undefined, undefined)).toBe(0);
    expect(materialFogViewOffset(0, true, true, 'additive')).toBe(
      translucentViewOffset('additive'),
    );
  });
  it.each([
    [false, false, true],
    [true, false, true],
    [false, true, true],
    [false, 'background', true],
    [false, false, false],
  ] as const)('admits vertex height fog (capture=%s atmosphere=%s active=%s)', (capture, atmosphere, active) => {
    const writes: { offset: number; floats: Float32Array }[] = [];
    const queue = {
      writeBuffer: (_buffer: Buffer, offset: number, data: Float32Array) => {
        writes.push({ offset, floats: data.slice() });
        return { ok: true, value: undefined } as const;
      },
    } as unknown as RhiQueue;
    const fog = {
      color: [0.5, 0.6, 0.7] as const,
      density: 0.2,
      heightFalloff: 0.1,
      maxOpacity: active ? 0.9 : 0,
      mode: 'exp' as const,
      near: 0,
      far: 100,
      skyOpacity: 1,
      vertexHeight: true,
    };
    writeViewUbo(
      queue,
      {} as Buffer,
      camera(),
      {
        kind: 'directional',
        direction: vec3.create(0, -1, 0),
        color: vec3.create(1, 1, 1),
        intensity: 1,
        contactShadowLength: 0,
      } as never,
      { point: [], spot: [] } as never,
      [],
      undefined,
      undefined,
      undefined,
      fog,
      atmosphere ? { ...earthAtmosphere, backgroundOnly: atmosphere === 'background' } : undefined,
      capture,
      12.5,
    );
    const main = writes[0]?.floats;
    const admitted = !capture && (!atmosphere || atmosphere === 'background') && active;
    expect(main?.[321]).toBe(admitted ? 1 : 0);
    expect(main?.[322]).toBeCloseTo(admitted ? 0.2 * Math.exp(-0.1 * CAMERA_HEIGHT) : 0, 6);
    const disabled = slotAt(writes, UNFOGGED_VIEW_UNIFORM_OFFSET);
    // A view whose base slot fogs opaque surfaces inline keeps the identity copy:
    // the admitted display route, and every raw scene capture.
    if (!admitted && !capture) {
      expect(disabled).toBeUndefined();
      return;
    }
    expect(disabled).toBeDefined();
    const expected = main?.slice();
    if (expected === undefined || disabled === undefined) throw Error('Missing display uploads');
    expected[289] = 0;
    expected[290] = 0;
    expected[321] = 0;
    expect(disabled).toEqual(expected);
    expect(disabled[291]).toBe(12.5);
    if (capture) return;
    for (const composition of ['straight', 'premultiplied', 'additive'] as const) {
      const blended = slotAt(writes, translucentViewOffset(composition));
      expect(blended?.[321]).toBe(1);
    }
    expect(UNFOGGED_VIEW_UNIFORM_OFFSET % 256).toBe(0);
    expect(UNFOGGED_VIEW_UNIFORM_OFFSET + VIEW_UNIFORM_BYTES).toBeLessThanOrEqual(
      PLANAR_REFLECTION_UNIFORM_OFFSET,
    );
  });

  it('keeps fast aerial perspective separate from the UE5 route in the View flags', () => {
    const flags = (profile: Parameters<typeof writeViewUbo>[18], ue5 = false) => {
      const writes: Float32Array[] = [];
      const queue = {
        writeBuffer: (_buffer: Buffer, _offset: number, data: Float32Array) => {
          writes.push(data.slice());
          return { ok: true, value: undefined } as const;
        },
      } as unknown as RhiQueue;
      const light = {
        kind: 'directional' as const,
        direction: vec3.create(0, -1, 0),
        color: vec3.create(1, 1, 1),
        intensity: 1,
        contactShadowLength: 0,
      } as never;
      writeViewUbo(
        queue,
        {} as Buffer,
        camera(),
        light,
        { point: [], spot: [], directional: light } as never,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        earthAtmosphere,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        profile,
        false,
        false,
        false,
        ue5,
      );
      return writes[0]?.[319];
    };

    expect(flags({ aerialPerspectiveQuality: 'fast' })).toBe(19);
    expect(flags(undefined, true)).toBe(7);
  });

  it('keeps local lights in the Cluster transport without changing the shared View payload', () => {
    const uploads: Float32Array[] = [];
    const queue = {
      writeBuffer: (_buffer: Buffer, _offset: number, data: Float32Array) => {
        uploads.push(data.slice());
        return { ok: true, value: undefined } as const;
      },
    } as unknown as RhiQueue;
    for (const count of [0, 1, 5]) {
      writeViewUbo(
        queue,
        {} as Buffer,
        camera(),
        {
          kind: 'directional',
          direction: vec3.create(0, -1, 0),
          color: vec3.create(1, 1, 1),
          intensity: 1,
          contactShadowLength: 0,
        } as never,
        {
          point: Array.from({ length: count }, () => ({
            position: vec3.create(1, 2, 3),
            color: vec3.create(4, 5, 6),
            invRangeSquared: 0.25,
            lightingChannels: 0x80000001,
          })),
          spot: [],
          rect: [],
        } as never,
        [],
        VIEW_UNIFORM_SLOT_STRIDE * 25,
      );
    }
    expect(uploads).toHaveLength(3);
    expect(uploads[0]?.byteLength).toBe(VIEW_UNIFORM_BYTES);
    expect(uploads[1]).toEqual(uploads[0]);
    expect(uploads[2]).toEqual(uploads[0]);
  });

  it('classifies the blend state a writer composes through', () => {
    expect(translucentFogComposition(undefined)).toBeUndefined();
    expect(translucentFogComposition(blend(add('src-alpha', 'one-minus-src-alpha')))).toBe(
      'straight',
    );
    expect(translucentFogComposition(blend(add('one', 'one-minus-src-alpha')))).toBe(
      'premultiplied',
    );
    expect(translucentFogComposition(blend(add('one', 'one')))).toBe('additive');
    expect(translucentFogComposition(blend(add('src-alpha', 'one')))).toBe('additive');
    // Modulate and min/max blends have no fog composition; they keep the unfogged slot.
    expect(translucentFogComposition(blend(add('dst', 'zero')))).toBeUndefined();
    expect(
      translucentFogComposition(blend({ srcFactor: 'one', dstFactor: 'one', operation: 'max' })),
    ).toBeUndefined();
  });

  it('places one aligned View copy per composition after the reflection probes', () => {
    const offsets = (['straight', 'premultiplied', 'additive'] as const).map(translucentViewOffset);
    expect(offsets[0]).toBe(
      VIEW_UNIFORM_SLOT_STRIDE *
        (REFLECTION_PROBE_VIEW_SLOT_BASE + REFLECTION_PROBE_VIEW_SLOT_COUNT),
    );
    expect(offsets.map((offset) => offset % 256)).toEqual([0, 0, 0]);
    expect(new Set(offsets).size).toBe(3);
    expect(Math.max(...offsets) + VIEW_UNIFORM_BYTES).toBeLessThanOrEqual(
      PLANAR_REFLECTION_UNIFORM_OFFSET,
    );
    expect(PLANAR_REFLECTION_UNIFORM_OFFSET + VIEW_UNIFORM_BYTES).toBeLessThanOrEqual(
      VIEW_UNIFORM_BUFFER_SIZE,
    );
  });

  it('writes the display View once per composition with only the slot lane changed', () => {
    const writes: { offset: number; floats: Float32Array }[] = [];
    const queue = {
      writeBuffer: (_buffer: Buffer, offset: number, data: Float32Array) => {
        writes.push({ offset, floats: data.slice() });
        return { ok: true, value: undefined } as const;
      },
    } as unknown as RhiQueue;
    const light = {
      kind: 'directional' as const,
      direction: vec3.create(0, -1, 0),
      color: vec3.create(1, 1, 1),
      intensity: 1,
      contactShadowLength: 0,
    } as never;
    const fog = {
      color: [0.5, 0.6, 0.7] as const,
      density: 0.2,
      heightFalloff: 0.1,
      maxOpacity: 0.9,
      mode: 'exp' as const,
      near: 0,
      far: 100,
      skyOpacity: 1,
    };
    writeViewUbo(
      queue,
      {} as Buffer,
      camera(),
      light,
      { point: [], spot: [] } as never,
      [],
      undefined,
      undefined,
      undefined,
      fog,
    );
    const main = writes[0]?.floats ?? new Float32Array();
    expect(writes[0]?.offset).toBe(0);
    expect(Array.from(main.slice(284, 292))).toEqual(
      Array.from(new Float32Array([0.5, 0.6, 0.7, 0.2, 0.1, 0.9, 0, 0])),
    );
    for (const [index, composition] of (
      ['straight', 'premultiplied', 'additive'] as const
    ).entries()) {
      const copy = slotAt(writes, translucentViewOffset(composition));
      expect(copy?.[290]).toBe(index + 1);
      const expected = main.slice();
      expected[290] = index + 1;
      expect(copy).toEqual(expected);
    }

    expect(writes).toHaveLength(2);
    writes.length = 0;
    writeViewUbo(
      queue,
      {} as Buffer,
      camera(),
      light,
      { point: [], spot: [] } as never,
      [],
      VIEW_UNIFORM_SLOT_STRIDE * 25,
    );
    // Auxiliary captures keep their own unfogged slot and never rewrite the display copies.
    expect(writes.map((write) => write.offset)).toEqual([VIEW_UNIFORM_SLOT_STRIDE * 25]);
  });

  it('signs the Three.js fog laws into the existing fog lanes', () => {
    const lanes = (fog: Parameters<typeof writeViewUbo>[9]): number[] => {
      const writes: Float32Array[] = [];
      const queue = {
        writeBuffer: (_buffer: Buffer, _offset: number, data: Float32Array) => {
          writes.push(data.slice());
          return { ok: true, value: undefined } as const;
        },
      } as unknown as RhiQueue;
      const light = {
        kind: 'directional' as const,
        direction: vec3.create(0, -1, 0),
        color: vec3.create(1, 1, 1),
        intensity: 1,
        contactShadowLength: 0,
      } as never;
      const empty = { point: [], spot: [] } as never;
      writeViewUbo(queue, {} as Buffer, camera(), light, empty, [], 0, undefined, undefined, fog);
      return Array.from(writes[0]?.slice(284, 291) ?? []);
    };
    const base = {
      color: [0.25, 0.5, 0.75] as const,
      density: 0.5,
      heightFalloff: 0,
      maxOpacity: 0.75,
      near: 2,
      far: 8,
      skyOpacity: 1,
    };
    expect(lanes({ ...base, mode: 'exp' })).toEqual([0.25, 0.5, 0.75, 0.5, 0, 0.75, 0]);
    expect(lanes({ ...base, mode: 'exp2' })).toEqual([0.25, 0.5, 0.75, -0.5, 0, 0.75, 0]);
    expect(lanes({ ...base, mode: 'linear' })).toEqual([0.25, 0.5, 0.75, 8, 2, -0.75, 0]);
    // Linear fog needs no density; an empty range or zero opacity stays unfogged.
    expect(lanes({ ...base, mode: 'linear', density: 0 })).toEqual([
      0.25, 0.5, 0.75, 8, 2, -0.75, 0,
    ]);
    expect(lanes({ ...base, mode: 'linear', maxOpacity: 0 })).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('packs Fog.skyOpacity into fogSky.x at float 320 and leaves the fog lanes unchanged', () => {
    const payload = (fog: Parameters<typeof writeViewUbo>[9]): Float32Array => {
      const writes: Float32Array[] = [];
      const queue = {
        writeBuffer: (_buffer: Buffer, _offset: number, data: Float32Array) => {
          writes.push(data.slice());
          return { ok: true, value: undefined } as const;
        },
      } as unknown as RhiQueue;
      const light = {
        kind: 'directional' as const,
        direction: vec3.create(0, -1, 0),
        color: vec3.create(1, 1, 1),
        intensity: 1,
        contactShadowLength: 0,
      } as never;
      const empty = { point: [], spot: [] } as never;
      writeViewUbo(queue, {} as Buffer, camera(), light, empty, [], 0, undefined, undefined, fog);
      return writes[0] ?? new Float32Array();
    };
    const fog = {
      color: [0.25, 0.5, 0.75] as const,
      density: 0.5,
      heightFalloff: 0,
      maxOpacity: 0.75,
      mode: 'exp' as const,
      near: 0,
      far: 100,
    };
    const physical = payload({ ...fog, skyOpacity: 1 });
    const clear = payload({ ...fog, skyOpacity: 0 });
    const half = payload({ ...fog, skyOpacity: 0.25 });
    expect(physical.length).toBe(VIEW_UNIFORM_BYTES / 4);
    expect(Array.from(physical.slice(320, 324))).toEqual([1, 0, 0, 0]);
    expect(Array.from(clear.slice(320, 324))).toEqual([0, 0, 0, 0]);
    expect(half[320]).toBe(0.25);
    // Surface facts (fog lanes, translucent slot) do not depend on skyOpacity.
    expect(Array.from(clear.slice(284, 292))).toEqual(Array.from(physical.slice(284, 292)));
    // Inactive fog leaves the sky lane zero like every other fog lane.
    expect(payload({ ...fog, maxOpacity: 0, skyOpacity: 1 })[320]).toBe(0);
    expect(payload(undefined)[320]).toBe(0);
  });
});
