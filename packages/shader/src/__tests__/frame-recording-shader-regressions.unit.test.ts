import { describe, expect, it } from 'vitest';
import {
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
} from '../kernel-frame/csm-math.js';
import { extractProjectionNearFar } from '../kernel-frame/depth-pyramid.js';
import {
  AtmosphereMediumSigTracker,
  writeAtmosphereProjectionBounds,
} from '../kernel-frame/features/atmosphere-medium-sig.js';
import type { KernelAssetApi } from '../kernel-frame/kernel-interfaces.js';
import { ok, type TextureId } from '../kernel-frame/kernel-primitives.js';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '../kernel-frame/math.js';
import { packContactShadowUniform } from '../kernel-frame/standard-fallback-uniforms.js';
import { createStandardResources } from '../kernel-frame/standard-renderer-resources.js';
import { TemporalHistoryPool } from '../kernel-frame/temporal-history.js';

function makeMockAssets(): KernelAssetApi & {
  registeredPrograms: number;
  destroyedTextures: TextureId[];
} {
  let nextId = 1;
  const destroyedTextures: TextureId[] = [];
  const api = {
    registeredPrograms: 0,
    destroyedTextures,
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    uploadTexture: () => ok(undefined),
    destroyTexture: (id: TextureId) => {
      destroyedTextures.push(id);
      return ok(undefined);
    },
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    registerShaderProgram: () => {
      api.registeredPrograms += 1;
      return ok(nextId++ as never);
    },
    destroyShaderProgram: () => ok(undefined),
  };
  return api as unknown as KernelAssetApi & {
    registeredPrograms: number;
    destroyedTextures: TextureId[];
  };
}

describe('Frame recording shader regressions', () => {
  it('matches the projection range for distant, infinite and orthographic views', () => {
    const out = new Float32Array(352);
    const view = new Float32Array(16);
    const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 200, new Float32Array(16));
    const ortho = new Float32Array(16);
    ortho[0] = ortho[5] = ortho[10] = ortho[15] = 1;
    for (const viewProj of [proj, ortho]) {
      for (const far of [200, 2e8, 1e16, Number.POSITIVE_INFINITY, Number.NaN, undefined]) {
        const camera = {
          position: [0, 0, 0] as const,
          view,
          proj: viewProj,
          viewProj,
          near: 0.1,
          ...(far === undefined ? {} : { far }),
        };
        const range = extractProjectionNearFar(camera);
        for (const capture of [true, false]) {
          writeAtmosphereProjectionBounds(out, camera, viewProj, capture);
          expect(out[228]).toBe(Math.fround(range.near));
          expect(out[229]).toBe(Math.fround(range.far));
          expect(out[230]).toBe(capture ? 0 : range.isOrtho);
          expect(out[231]).toBe(0);
        }
      }
    }
  });

  it('computes identical texel-snapped cascades with full scratch and minimal legacy scratch', () => {
    const view = kernelMat4LookAt([0, 3, 12], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 200, new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    const camera = { position: [0, 3, 12] as const, view, proj, viewProj, near: 0.1, far: 200 };
    const light = {
      id: 1,
      kind: 'directional' as const,
      direction: [-0.4, -0.8, -0.45] as const,
      color: [1, 1, 1] as const,
      intensity: 2,
      castShadow: true,
      shadowDistance: 40,
    };

    const run = (stripOptional: boolean) => {
      const scratch = createTexelSnappedCsmScratch();
      if (stripOptional) {
        delete (scratch as { cameraBasis?: Float64Array }).cameraBasis;
        delete (scratch as { lightTarget?: [number, number, number] }).lightTarget;
      }
      const vps = [new Float32Array(16), new Float32Array(16)];
      const cullVps = [new Float32Array(16), new Float32Array(16)];
      const pos: [number, number, number][] = [
        [0, 0, 0],
        [0, 0, 0],
      ];
      const masks = new Uint32Array(2);
      const ubos = [new Float32Array(64), new Float32Array(64)];
      const okFlag = computeTexelSnappedCascades(
        camera,
        light,
        -0.4,
        -0.8,
        -0.45,
        1024,
        2,
        vps,
        cullVps,
        pos,
        masks,
        ubos,
        createCsmRetainedState(),
        scratch,
      );
      expect(okFlag).toBe(true);
      return { vps, cullVps, pos, masks };
    };

    const full = run(false);
    const legacy = run(true);
    expect(full.vps[0]).toEqual(legacy.vps[0]);
    expect(full.vps[1]).toEqual(legacy.vps[1]);
    expect(full.cullVps[0]).toEqual(legacy.cullVps[0]);
    expect(full.pos).toEqual(legacy.pos);
    expect(full.masks).toEqual(legacy.masks);
  });

  it('keeps uniformProgram integer keys collision-free across flags, filters, depth, and shading modes', () => {
    const assets = makeMockAssets();
    const res = createStandardResources(assets, false, 'rgba16float', 'rgba8unorm', false);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const get = res.value.getUniformPbrShader;
    expect(get).toBeDefined();
    if (get === undefined) return;
    const before = assets.registeredPrograms;

    const ids = new Set<number>();
    const combos: Array<Parameters<typeof get>> = [
      ['opaque', 0, 1, 0, true, false, true, { metallic: 0 }],
      ['opaque', 1, 1, 0, true, false, true, { metallic: 0 }],
      ['instanced', 0, 1, 0, true, false, true, { metallic: 0 }],
      ['opaque-skinned', 0, 1, 0, true, false, true, { metallic: 0 }],
      ['opaque', 0, 1, 1, true, false, true, { metallic: 0 }],
      ['opaque', 0, 1, 127, true, false, true, { metallic: 0 }],
      ['opaque', 0, 1, 128, true, false, true, { metallic: 0 }],
      ['opaque', 0, 1, 0, false, false, true, { metallic: 0 }],
      ['opaque', 0, 1, 0, true, true, true, { metallic: 0 }],
      ['opaque', 0, 1, 0, true, false, false, { metallic: 0 }],
      ['opaque', 0, 1, 0, true, false, true, { metallic: 1 }],
      ['opaque', 0, 1, 0, true, false, true, { metallic: 0, specularAa: false }],
      ['opaque', 0, 1, 0, true, false, true, { metallic: 0, mobileBrdf: true }],
      [
        'opaque-skinned',
        0,
        1,
        0,
        true,
        false,
        true,
        { metallic: 0, skinMesh: { vertexStrideBytes: 52, hasExternalVb: false } as never },
      ],
    ];
    for (const args of combos) {
      const id = get(...args);
      expect(id).toBeGreaterThan(0);
      ids.add(id);
    }
    expect(ids.size).toBe(combos.length);
    const afterFirst = assets.registeredPrograms;
    expect(afterFirst - before).toBe(combos.length);

    // Repeating every lookup hits existing registrations with zero new compiles.
    for (let i = 0; i < combos.length; i++) {
      expect(get(...(combos[i] as Parameters<typeof get>))).toBe([...ids][i]);
    }
    expect(assets.registeredPrograms).toBe(afterFirst);
    res.value.dispose();
  });

  it('advances TemporalHistoryPool cleanly with 0 hooks and populates commit hook sets when registered', () => {
    const assets = makeMockAssets();
    const pool = new TemporalHistoryPool(assets as never);
    // No entries, no hooks: safe no-op.
    pool.advanceFrame();

    const first = pool.acquire('hist', {
      width: 64,
      height: 64,
      format: 'rgba16float',
      usage: 0x10,
      labelPrefix: 'hist',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.historyValid).toBe(false);

    // Advance with 0 hooks must still promote validity and clear touched flag.
    pool.advanceFrame();
    const second = pool.acquire('hist', {
      width: 64,
      height: 64,
      format: 'rgba16float',
      usage: 0x10,
      labelPrefix: 'hist',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.historyValid).toBe(true);

    // With a commitHook registered, epochs and viewKeys sets must be populated.
    let seenEpochs: number[] = [];
    let seenViews: string[] = [];
    pool.registerCommitHook('obs', (ctx) => {
      seenEpochs = [...ctx.epochs];
      seenViews = [...ctx.viewKeys];
    });
    pool.advanceFrame();
    expect(seenEpochs.length).toBeGreaterThan(0);
    expect(seenViews).toContain('main');
    pool.dispose();
  });

  it('preserves kernelMat4LookAt parity against Math.hypot across zeros, NaN, infinities, near-threshold, and extreme scales', () => {
    const refLookAt = (
      eye: readonly [number, number, number],
      target: readonly [number, number, number],
      up: readonly [number, number, number],
    ): Float32Array => {
      const out = new Float32Array(16);
      let zx = eye[0] - target[0];
      let zy = eye[1] - target[1];
      let zz = eye[2] - target[2];
      let len = Math.hypot(zx, zy, zz);
      if (len < 1e-6) {
        zz = 1;
        len = 1;
      }
      zx /= len;
      zy /= len;
      zz /= len;
      let xx = up[1] * zz - up[2] * zy;
      let xy = up[2] * zx - up[0] * zz;
      let xz = up[0] * zy - up[1] * zx;
      len = Math.hypot(xx, xy, xz);
      if (len < 1e-6) {
        xx = 1;
        xy = 0;
        xz = 0;
      } else {
        xx /= len;
        xy /= len;
        xz /= len;
      }
      const yx = zy * xz - zz * xy;
      const yy = zz * xx - zx * xz;
      const yz = zx * xy - zy * xx;
      out[0] = xx;
      out[1] = yx;
      out[2] = zx;
      out[3] = 0;
      out[4] = xy;
      out[5] = yy;
      out[6] = zy;
      out[7] = 0;
      out[8] = xz;
      out[9] = yz;
      out[10] = zz;
      out[11] = 0;
      out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
      out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
      out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
      out[15] = 1;
      return out;
    };
    const cases: Array<
      [
        readonly [number, number, number],
        readonly [number, number, number],
        readonly [number, number, number],
      ]
    > = [
      [
        [0, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [-0, 0, 1e-6 - 1e-12],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [0, 0, 1e-6],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [0, 0, 1e-6 + 1e-12],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [0, 5, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [1e-200, -1e-200, 1e-200],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [1e200, 1e200, -1e200],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [5e-324, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [Number.MAX_VALUE, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [Number.NaN, 1, 2],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [Number.POSITIVE_INFINITY, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      [
        [0, 0, 10],
        [0, 0, 0],
        [0, Number.NEGATIVE_INFINITY, 0],
      ],
    ];
    for (const [eye, target, up] of cases) {
      const got = kernelMat4LookAt(eye, target, up, new Float32Array(16));
      const want = refLookAt(eye, target, up);
      for (let i = 0; i < 16; i++) {
        if (Number.isNaN(want[i] as number)) {
          expect(Number.isNaN(got[i] as number)).toBe(true);
        } else {
          expect(Object.is(got[i], want[i])).toBe(true);
        }
      }
    }
  });

  it('preserves atmosphere signature rounding, A->B->A, projection bounds, and extreme contact-shadow directions', () => {
    const tracker = new AtmosphereMediumSigTracker();
    const rayleigh: [number, number, number] = [5.8e-6, 1.35e-5, 3.31e-5];
    const ground: [number, number, number] = [0.1, 0.2, 0.3];
    const state = {
      physical: false,
      planetRadius: 6360000,
      atmosphereHeight: 100000,
      rayleighScattering: rayleigh,
      rayleighScaleHeight: 8000,
      mieScattering: 2.1e-5,
      mieAbsorption: 2.1e-6,
      mieScaleHeight: 1200,
      mieAnisotropy: 0.8,
      absorption: [6.5e-7, 1.881e-6, 8.5e-8] as const,
      absorptionPeakHeight: 25000,
      absorptionHalfWidth: 15000,
      multipleScattering: 1,
      groundColor: ground,
      aerialPerspectiveDistanceScale: 1,
      aerialPerspectiveQuality: 'fast',
      sampleCountMaxPerSlice: 2,
    };
    const s0 = tracker.compute(state);
    state.planetRadius = 6360000.001;
    expect(tracker.compute(state)).toBe(s0);
    state.planetRadius = 6360000.01;
    expect(tracker.compute(state)).not.toBe(s0);
    state.planetRadius = 6360000;
    expect(tracker.compute(state)).toBe(s0);
    rayleigh[0] = 5.801e-6;
    expect(tracker.compute(state)).not.toBe(s0);
    rayleigh[0] = 5.8e-6;
    expect(tracker.compute(state)).toBe(s0);
    ground[1] = -0;
    expect(tracker.compute(state)).not.toBe(s0);
    ground[1] = 0.2;
    expect(tracker.compute(state)).toBe(s0);

    const viewUbo = new Float32Array(352);
    const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 200, new Float32Array(16));
    writeAtmosphereProjectionBounds(
      viewUbo,
      {
        position: [0, 0, 0],
        view: new Float32Array(16),
        proj,
        viewProj: proj,
        near: 0.1,
        far: 200,
      },
      proj,
      false,
    );
    expect(viewUbo[228]).toBeCloseTo(0.1, 6);
    expect(viewUbo[229]).toBeCloseTo(200, 4);
    expect(viewUbo[230]).toBe(0);

    const csOut = new Float32Array(40);
    const invScratch = new Float32Array(16);
    const view = kernelMat4LookAt([0, 3, 12], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const vp = kernelMat4Multiply(proj, view, new Float32Array(16));
    for (const dir of [
      [0, 0, 0] as const,
      [1e200, 0, 0] as const,
      [1e-200, 0, 0] as const,
      [Number.NaN, -1, 0] as const,
    ]) {
      packContactShadowUniform(
        csOut,
        invScratch,
        {
          width: 320,
          height: 240,
          camera: { position: [0, 3, 12], view, proj, viewProj: vp, near: 0.1, far: 200 },
          lights: [],
        } as never,
        {
          id: 1,
          kind: 'directional',
          direction: dir,
          color: [1, 1, 1],
          intensity: 0,
          contactShadowLength: 0.25,
        },
      );
      if (dir[0] === 1e200) expect(csOut[32]).toBeCloseTo(-1, 6);
      if (dir[0] === 1e-200) expect(csOut[32]).toBeCloseTo(-1, 6);
      if (dir[0] === 0) {
        expect(csOut[32]).toBe(-0);
        expect(csOut[33]).toBe(-0);
        expect(csOut[34]).toBe(-0);
      }
      if (Number.isNaN(dir[0])) expect(Number.isNaN(csOut[32] as number)).toBe(true);
    }
  });
});
