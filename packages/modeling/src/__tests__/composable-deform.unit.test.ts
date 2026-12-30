import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_STRANDS,
  validateArapOptions,
  validateBendOptions,
  validateBudgetOptions,
  validateCageOptions,
  validateCurveDeformOptions,
  validateDraftOptions,
  validateFalloff,
  validateImplicitSmoothOptions,
  validateLatticeOptions,
  validatePipeNetworkOptions,
  validatePreserveConstraints,
  validateRemeshOptions,
  validateShrinkwrapOptions,
  validateSimplifyOptions,
  validateSmoothOptions,
  validateSpherizeOptions,
  validateStrandsOptions,
  validateSubdivideOptions,
  validateSubdLimitOptions,
  validateTaperOptions,
  validateTilingOptions,
  validateTwistOptions,
  validateVoxelOptions,
} from '../composable/deform';

describe('composable/deform pure TS validators & payloads (D01-D09, D15)', () => {
  it('has zero WASM imports and zero ambient transcendental calls', () => {
    const raw = readFileSync(resolve(import.meta.dirname, '../composable/deform.ts'), 'utf8');
    const codeOnly = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\.wasm\b|loadModeling|modeling-kernel/);
    expect(codeOnly).not.toMatch(/Math\.(hypot|cos|sin|atan2)\b/);
  });

  it('normalizes preserve constraints and packs ABI bit masks deterministically', () => {
    const def = validatePreserveConstraints();
    expect(def.ok).toBe(true);
    if (def.ok) {
      expect(def.value).toEqual({
        boundary: 1,
        sharp: 1,
        seam: 1,
        material: 1,
        label: 1,
        mask: 0b01_01_01_01_01,
      });
    }
    const mixed = validatePreserveConstraints({
      boundaries: 'pin',
      sharp: false,
      uvSeams: true,
      materials: 'pin',
      labels: false,
    });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.value.mask).toBe(2 | (0 << 2) | (1 << 4) | (2 << 6) | (0 << 8));
    }
  });

  it('enforces budget and cooperative cancellation options fail-closed', () => {
    expect(validateBudgetOptions({ cancelled: true })).toMatchObject({
      ok: false,
      error: { code: 'model-cancelled' },
    });
    expect(validateBudgetOptions({ workBudget: 0 })).toMatchObject({
      ok: false,
      error: { code: 'model-invalid-argument' },
    });
    expect(validateBudgetOptions({ workBudget: Number.NaN })).toMatchObject({
      ok: false,
      error: { code: 'model-invalid-argument' },
    });
    expect(validateBudgetOptions({ faceBudget: 1.5 })).toMatchObject({
      ok: false,
      error: { code: 'model-invalid-argument' },
    });
    const okBudget = validateBudgetOptions({ faceBudget: 1000, workBudget: 5000 });
    expect(okBudget.ok).toBe(true);
    if (okBudget.ok) expect(Object.isFrozen(okBudget.value)).toBe(true);
  });

  it('validates falloff and axis deformers (bend, twist, taper, spherize, lattice, cage)', () => {
    expect(validateFalloff({ radius: -0.1 }).ok).toBe(false);
    expect(validateFalloff({ radius: 0.5, curve: 'smooth', distance: 'connected' }).ok).toBe(true);

    expect(validateBendOptions({ axis: 'x', toward: '+x', angle: 30 }).ok).toBe(false);
    expect(validateBendOptions({ axis: 'x', toward: '+y', angle: 0 }).ok).toBe(false);
    expect(validateBendOptions({ axis: 'x', toward: '+y', angle: 361 }).ok).toBe(false);
    const origin = [0, 1, 2] as [number, number, number];
    const bend = validateBendOptions({
      axis: 'x',
      toward: '+y',
      angle: 45,
      origin,
      range: [-1, 1],
    });
    expect(bend.ok).toBe(true);
    origin[0] = 999;
    if (bend.ok) expect(bend.value.origin).toEqual([0, 1, 2]);

    expect(validateTwistOptions({ axis: 'y', angle: 0 }).ok).toBe(false);
    expect(validateTwistOptions({ axis: 'y', angle: 90 }).ok).toBe(true);

    expect(validateTaperOptions({ axis: 'y', factor: 1 }).ok).toBe(false);
    expect(validateTaperOptions({ axis: 'y', factor: 0.5, axes: ['y'] }).ok).toBe(false);
    const taper = validateTaperOptions({ axis: 'y', factor: 0.5, axes: ['x'] });
    expect(taper.ok).toBe(true);
    if (taper.ok) expect(taper.value.axesMask).toBe(1);

    expect(validateSpherizeOptions({ factor: 0.5, radii: [1, 0, 1] }).ok).toBe(false);
    expect(validateSpherizeOptions({ factor: 0.5, radii: [1, 1, 1] }).ok).toBe(true);

    expect(
      validateLatticeOptions({
        resolution: [2, 2, 2],
        offsets: [{ index: [2, 0, 0], offset: [0.1, 0, 0] }],
      }).ok,
    ).toBe(false);
    expect(
      validateLatticeOptions({
        resolution: [2, 2, 2],
        offsets: [
          { index: [1, 0, 0], offset: [0.1, 0, 0] },
          { index: [1, 0, 0], offset: [0.2, 0, 0] },
        ],
      }).ok,
    ).toBe(false);

    const pts = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as const;
    const faces = [
      [0, 2, 1],
      [0, 1, 3],
      [1, 2, 3],
      [0, 3, 2],
    ] as const;
    expect(validateCageOptions({ cage: { points: pts, faces }, deformed: pts.slice(1) }).ok).toBe(
      false,
    );
    expect(validateCageOptions({ cage: { points: pts, faces }, deformed: pts }).ok).toBe(true);
  });

  it('validates curveDeform, draft, smoothing, ARAP, and shrinkwrap', () => {
    expect(validateCurveDeformOptions({ points: [[0, 0, 0]], axis: 'z' }).ok).toBe(false);
    expect(
      validateCurveDeformOptions({
        points: [
          [0, 0, 0],
          [0, 0, 1],
        ],
        axis: 'z',
        stretch: true,
      }).ok,
    ).toBe(true);

    expect(validateDraftOptions({ direction: [0, 0, 0], angleDeg: 5 }).ok).toBe(false);
    expect(validateDraftOptions({ direction: [0, 2, 0], angleDeg: 45 }).ok).toBe(false);
    const draft = validateDraftOptions({ direction: [0, 3, 4], angleDeg: 5 });
    expect(draft.ok).toBe(true);
    if (draft.ok) {
      expect(draft.value.direction[1]).toBeCloseTo(0.6, 12);
      expect(draft.value.direction[2]).toBeCloseTo(0.8, 12);
    }

    expect(validateSmoothOptions({ iterations: 5, lambda: 0.5, mu: -0.5 }).ok).toBe(false);
    expect(validateSmoothOptions({ iterations: 5, lambda: 0.5, mu: -0.53 }).ok).toBe(true);
    expect(
      validateImplicitSmoothOptions({ lambda: 0.2, iterations: 2, preserveVolume: true }).ok,
    ).toBe(true);
    expect(validateArapOptions({ iterations: 0 }).ok).toBe(false);
    expect(validateArapOptions({ iterations: 8, pinSharp: true }).ok).toBe(true);

    expect(validateShrinkwrapOptions({ mode: 'project-dir' }).ok).toBe(false);
    expect(validateShrinkwrapOptions({ mode: 'nearest', offset: Number.NaN }).ok).toBe(false);
    expect(validateShrinkwrapOptions({ mode: 'nearest', maxDistance: -1 }).ok).toBe(false);
    const sw = validateShrinkwrapOptions({
      mode: 'project-dir',
      direction: [3, 4, 0],
      offset: 0.01,
    });
    expect(sw.ok).toBe(true);
    if (sw.ok) {
      expect(sw.value.mode).toBe(1);
      expect(sw.value.direction[0]).toBeCloseTo(0.6, 12);
      expect(sw.value.direction[1]).toBeCloseTo(0.8, 12);
    }
  });

  it('validates subdivide, limit, simplify, remesh, tiling, voxel, pipeNetwork, and strands', () => {
    expect(validateSubdivideOptions({ levels: 0 }).ok).toBe(false);
    expect(validateSubdivideOptions({ levels: 2, creaseSharpness: 0 }).ok).toBe(false);
    expect(validateSubdivideOptions({ levels: 2 }).ok).toBe(true);
    expect(validateSubdLimitOptions({ boundary: 'edgeOnly' }).ok).toBe(true);

    expect(validateSimplifyOptions({ maxValence: 2 }).ok).toBe(false);
    expect(validateSimplifyOptions({ silhouette: { views: [], weight: 2 } }).ok).toBe(false);
    const simp = validateSimplifyOptions({
      targetTriangles: 200,
      quadric: 'volume',
      clearance: 0.01,
      preserve: { sharp: 'pin', materials: 'pin' },
    });
    expect(simp.ok).toBe(true);
    if (simp.ok) expect(simp.value.preserve.sharp).toBe(2);

    expect(
      validateRemeshOptions({
        targetEdgeLength: 0.1,
        iterations: 3,
        adaptive: { error: 0.01, minEdge: 0.2 },
      }).ok,
    ).toBe(false);
    expect(
      validateRemeshOptions({
        targetEdgeLength: 0.1,
        iterations: 3,
        direction: { guides: 'principal', anisotropy: 7 },
      }).ok,
    ).toBe(false);
    expect(validateTilingOptions({ maxError: 0.01, iterations: 5 }).ok).toBe(true);

    expect(validateVoxelOptions({ voxelSize: 0.05, band: 2, sign: 'winding', iso: 0 }).ok).toBe(
      true,
    );
    expect(validateVoxelOptions({ voxelSize: 0.05, iso: Number.POSITIVE_INFINITY }).ok).toBe(false);

    expect(
      validatePipeNetworkOptions({
        nodes: [
          [0, 0, 0],
          [1, 0, 0],
        ],
        edges: [[0, 1]],
        radius: 1e-6,
        tolerance: 1e-5,
      }),
    ).toMatchObject({ ok: false, error: { code: 'model-precondition' } });
    expect(
      validatePipeNetworkOptions({
        nodes: [
          [0, 0, 0],
          [1, 0, 0],
        ],
        edges: [[0, 1]],
        radius: 0.05,
        ringSegments: 5,
      }).ok,
    ).toBe(false);
    expect(
      validatePipeNetworkOptions({
        nodes: [
          [0, 0, 0],
          [1, 0, 0],
        ],
        edges: [[0, 1]],
        radius: 0.05,
        weld: { radius: 0.01 },
        bend: { radius: 0.1 },
      }).ok,
    ).toBe(false);
    expect(
      validatePipeNetworkOptions({
        nodes: [
          [0, 0, 0],
          [1, 0, 0],
        ],
        edges: [[0, 1]],
        radius: 0.05,
        levels: 3,
        faceBudget: 16,
      }),
    ).toMatchObject({ ok: false, error: { code: 'model-work-budget' } });

    expect(
      validateStrandsOptions({
        count: DEFAULT_MAX_STRANDS + 1,
        path: [
          [0, 0, 0],
          [0, 0.1, 0],
        ],
        comb: [1, 0, 0],
      }),
    ).toMatchObject({ ok: false, error: { code: 'model-work-budget' } });
    expect(
      validateStrandsOptions({
        count: 4,
        path: [
          [0, 0, 0],
          [0, 0.1, 0],
        ],
        comb: [0, 0, 0],
      }).ok,
    ).toBe(false);
    expect(
      validateStrandsOptions({
        count: 8,
        path: [
          [0, 0, 0],
          [0, 0.1, 0],
          [0, 0.2, 0.1],
        ],
        comb: [0, 0, 1],
        faceBudget: 10,
      }),
    ).toMatchObject({ ok: false, error: { code: 'model-work-budget' } });
  });
});
