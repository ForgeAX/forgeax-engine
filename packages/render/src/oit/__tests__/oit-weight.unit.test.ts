import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createOitAccumulateColorTargets,
  createOitAccumulateDepthStencil,
  createOitCompositeKernelFeature,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelShaderProgramDesc,
  OIT_ACCUM_CLEAR,
  OIT_ACCUM_FORMAT,
  OIT_ACCUMULATE_WGSL_HELPER,
  OIT_COMPOSITE_BLEND_STATE,
  OIT_COMPOSITE_WGSL,
  OIT_FRAGMENT_ENTRY,
  OIT_PREMULTIPLIED_FRAGMENT_ENTRY,
  OIT_SHARED_BLEND_STATE,
  OIT_WEIGHT_CLEAR,
  ok,
  resolveOitWeightFormat,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import type { MaterialRenderState } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import * as weight from '../../__tests__/oit-reference.fixture';
import {
  CameraError,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
  transparencyFromF32,
} from '../../components/camera';
import { classifyOitDraw, OIT_ACCUMULATE_BLEND, OIT_INELIGIBLE_REASONS } from '../eligibility';
import { resolveTransparencyView, type TransparencyViewDrawInput } from '../view';

const OIT_WGSL = readFileSync(
  fileURLToPath(new URL('../../../../shader/src/oit.wgsl', import.meta.url)),
  'utf8',
);
const OIT_PBR_SHADERS_SOURCE = readFileSync(
  fileURLToPath(
    new URL('../../../../render-kernel/src/pipeline/oit-pbr-shaders.ts', import.meta.url),
  ),
  'utf8',
);

const STRAIGHT_OVER: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const PREMULTIPLIED_OVER: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const ADDITIVE: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
};

describe('OIT weight parity', () => {
  it('declares the CPU reference constants in oit.wgsl', () => {
    const declared = new Map<string, number>();
    for (const match of OIT_WGSL.matchAll(/const (OIT_\w+)\s*:\s*f32\s*=\s*([0-9.eE+-]+);/g))
      declared.set(match[1] as string, Number(match[2]));
    const reference: Record<string, number> = {
      OIT_WEIGHT_MIN: weight.OIT_WEIGHT_MIN,
      OIT_WEIGHT_MAX: weight.OIT_WEIGHT_MAX,
      OIT_WEIGHT_NUMERATOR: weight.OIT_WEIGHT_NUMERATOR,
      OIT_WEIGHT_DEPTH_SCALE: weight.OIT_WEIGHT_DEPTH_SCALE,
      OIT_WEIGHT_BIAS: weight.OIT_WEIGHT_BIAS,
      OIT_STORAGE_SCALE: weight.OIT_STORAGE_SCALE,
    };
    expect(Object.fromEntries(declared)).toEqual(reference);
  });

  it('matches the three.js r187 depth weight and its clamp', () => {
    expect(weight.oitDepthWeight(0)).toBeCloseTo(weight.OIT_WEIGHT_MAX, 9);
    expect(weight.oitDepthWeight(1e6)).toBe(weight.OIT_WEIGHT_MIN);
    const near = weight.oitDepthWeight(40);
    const far = weight.oitDepthWeight(80);
    expect(near).toBeGreaterThan(far);
    expect(near).toBeCloseTo(0.03 / ((40 / 200) ** 4 + 1e-5), 6);
  });

  it('accumulates order-independently and composites over the background', () => {
    const fragments: weight.OitFragment[] = [
      { color: [1, 0, 0], alpha: 0.6, viewDepth: 4.5 },
      { color: [0, 1, 0], alpha: 0.5, viewDepth: 5 },
      { color: [0, 0, 1], alpha: 0.4, viewDepth: 5.5 },
    ];
    const forward = weight.oitAccumulation(fragments);
    const reversed = weight.oitAccumulation([...fragments].reverse());
    expect(reversed.revealage).toBeCloseTo(forward.revealage, 12);
    expect(reversed.weight).toBeCloseTo(forward.weight, 12);
    expect(forward.revealage).toBeCloseTo(0.4 * 0.5 * 0.6, 12);
    const composed = weight.oitComposite(fragments, [0.25, 0.25, 0.25]);
    expect(weight.oitComposite([...fragments].reverse(), [0.25, 0.25, 0.25])).toEqual(composed);
    // One layer is exact; the approximation gap appears only with overlap.
    const single = fragments.slice(0, 1);
    const exact = weight.sortedComposite(single, [0.25, 0.25, 0.25]);
    weight.oitComposite(single, [0.25, 0.25, 0.25]).forEach((value, c) => {
      expect(value).toBeCloseTo(exact[c] ?? 0, 6);
    });
  });

  it('matches the squared alpha contribution and keeps faint fragments', () => {
    const layer = { color: [1, 1, 1], alpha: 0.0005, viewDepth: 1 } as const;
    const accumulation = weight.oitAccumulation([layer]);
    expect(accumulation.revealage).toBe(1 - layer.alpha);
    const expectedWeight = (0.03 / ((1 / 200) ** 4 + 1e-5)) * (layer.alpha ** 2 / 8);
    expect(accumulation.weight).toBeCloseTo(expectedWeight, 12);
    expect(weight.oitAccumulation([{ ...layer, alpha: 0 }])).toEqual({
      color: [0, 0, 0],
      revealage: 1,
      weight: 0,
    });
    const dense = weight.oitAccumulation(Array(64).fill({ ...layer, color: [2, 2, 2], alpha: 1 }));
    expect(dense.color[0]).toBeLessThan(65504);
  });
});

describe('classifyOitDraw', () => {
  const eligible = (renderState: MaterialRenderState | undefined) =>
    classifyOitDraw({
      materialShaderId: 'forgeax::default-unlit',
      skinned: false,
      renderState,
      fragmentEntry: 'fs_main',
    });

  it('accepts straight and premultiplied over on the built-in programs', () => {
    expect(eligible({ blend: STRAIGHT_OVER })).toEqual({ eligible: true, premultiplied: false });
    expect(eligible({ blend: PREMULTIPLIED_OVER })).toEqual({
      eligible: true,
      premultiplied: true,
    });
    expect(
      classifyOitDraw({
        materialShaderId: undefined,
        skinned: false,
        renderState: { blend: STRAIGHT_OVER },
        fragmentEntry: undefined,
      }),
    ).toEqual({ eligible: true, premultiplied: false });
  });

  it('names every closed ineligible reason', () => {
    const reasons = [
      eligible({ blend: ADDITIVE }),
      eligible(undefined),
      eligible({ blend: STRAIGHT_OVER, depthWriteEnabled: true }),
      classifyOitDraw({
        materialShaderId: 'game::custom',
        skinned: false,
        renderState: { blend: STRAIGHT_OVER },
        fragmentEntry: 'fs_main',
      }),
      classifyOitDraw({
        materialShaderId: 'forgeax::default-unlit',
        skinned: true,
        renderState: { blend: STRAIGHT_OVER },
        fragmentEntry: 'fs_main',
      }),
      classifyOitDraw({
        materialShaderId: 'forgeax::default-unlit',
        skinned: false,
        renderState: { blend: STRAIGHT_OVER },
        fragmentEntry: 'fs_custom',
      }),
    ].map((result) => (result.eligible ? 'eligible' : result.reason));
    expect(reasons).toEqual([
      'blend-not-eligible',
      'blend-not-eligible',
      'depth-write-enabled',
      'program-without-oit-output',
      'program-without-oit-output',
      'program-without-oit-output',
    ]);
    expect(new Set(reasons)).toEqual(new Set(OIT_INELIGIBLE_REASONS));
  });

  it('owns shared blend, Reverse-Z read-only depth, single-sample composite feature, and real PBR OIT shaders', () => {
    const registered: KernelShaderProgramDesc[] = [];
    const createdBuffers: unknown[] = [];
    let nextId = 1;
    const assets: KernelAssetApi & KernelOwnedAssetApi = {
      createMesh: () => ok(nextId++ as never),
      destroyMesh: () => ok(undefined),
      createTexture: () => ok(nextId++ as never),
      destroyTexture: () => ok(undefined),
      createDynamicTexture: () => ok(nextId++ as never),
      uploadDynamicTexture: () => ok(undefined),
      destroyDynamicTexture: () => ok(undefined),
      createBuffer: (desc) => {
        createdBuffers.push(desc);
        return ok(nextId++ as never);
      },
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
      createSampler: () => ok(nextId++ as never),
      destroySampler: () => ok(undefined),
      registerShaderProgram: (desc) => {
        registered.push(desc);
        return ok(nextId++ as ShaderProgramId);
      },
      destroyShaderProgram: () => ok(undefined),
      createMaterial: () => ok(nextId++ as never),
      destroyMaterial: () => ok(undefined),
    };

    // Authoritative accumulate pipeline descriptors (shared across both WBOIT MRTs).
    expect(OIT_SHARED_BLEND_STATE).toEqual(OIT_ACCUMULATE_BLEND);
    expect(OIT_ACCUM_FORMAT).toBe('rgba16float');
    expect(OIT_ACCUM_CLEAR).toEqual([0, 0, 0, 1]);
    expect(OIT_WEIGHT_CLEAR).toEqual([0, 0, 0, 0]);
    expect(resolveOitWeightFormat(true)).toBe('r16float');
    expect(resolveOitWeightFormat(false)).toBe('rgba16float');
    expect(createOitAccumulateColorTargets(true)).toEqual([
      { format: 'rgba16float', blendState: OIT_ACCUMULATE_BLEND },
      { format: 'r16float', blendState: OIT_ACCUMULATE_BLEND },
    ]);
    expect(createOitAccumulateColorTargets(false)).toEqual([
      { format: 'rgba16float', blendState: OIT_ACCUMULATE_BLEND },
      { format: 'rgba16float', blendState: OIT_ACCUMULATE_BLEND },
    ]);
    expect(createOitAccumulateDepthStencil('depth32float')).toEqual({
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    });
    expect(createOitAccumulateDepthStencil('depth32float-stencil8')).toEqual({
      format: 'depth32float-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    });

    // `createOitCompositeKernelFeature` registers only the 1x composite pipeline (zero CPU stub shaders or buffers).
    const feature = createOitCompositeKernelFeature(assets).unwrap();
    try {
      expect(createdBuffers).toHaveLength(0);
      expect(registered).toHaveLength(1);
      expect(registered.filter((desc) => desc.fragmentEntryPoint === OIT_FRAGMENT_ENTRY)).toEqual(
        [],
      );
      expect(registered[0]).toMatchObject({
        code: OIT_COMPOSITE_WGSL,
        vertexEntryPoint: 'vs_oit_composite',
        fragmentEntryPoint: 'fs_oit_composite',
        colorTargets: [{ format: 'rgba16float', blendState: OIT_COMPOSITE_BLEND_STATE }],
      });
      expect(registered[0]?.sampleCount).toBeUndefined();
      expect(feature.weightFormat).toBe('r16float');
      expect(feature.hdrFormat).toBe('rgba16float');
      expect(feature.getState()).toEqual({
        enabled: false,
        eligibleCount: 0,
        r16floatRenderable: true,
        hdrFormat: 'rgba16float',
      });
      feature.setState({ enabled: true, eligibleCount: 3 });
      expect(feature.getState()).toMatchObject({ enabled: true, eligibleCount: 3 });
      feature.clear();
      expect(feature.getState()).toMatchObject({ enabled: false, eligibleCount: 0 });
    } finally {
      feature.dispose();
    }

    // Real ECS PBR/Unlit OIT accumulation shaders live in `oit-pbr-shaders.ts` and splice `OIT_ACCUMULATE_WGSL_HELPER`.
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('struct OitOutput');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('fn oitDepthWeight(');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('fn oitAccumulateProjected(');
    expect(OIT_PBR_SHADERS_SOURCE).toContain(OIT_FRAGMENT_ENTRY);
    expect(OIT_PBR_SHADERS_SOURCE).toContain(OIT_PREMULTIPLIED_FRAGMENT_ENTRY);
    expect(OIT_PBR_SHADERS_SOURCE).toContain('OIT_ACCUMULATE_WGSL_HELPER');
    expect(OIT_PBR_SHADERS_SOURCE).toContain('WGSL_KERNEL_4BGL_PBR_OIT');
    expect(OIT_PBR_SHADERS_SOURCE).toContain('WGSL_KERNEL_4BGL_SKINNED_OIT');
    expect(OIT_PBR_SHADERS_SOURCE).toContain('WGSL_KERNEL_UNIFORM_PBR_OIT');
    expect(OIT_PBR_SHADERS_SOURCE).toContain('WGSL_KERNEL_UNIFORM_UNLIT_OIT');
  });
});

describe('resolveTransparencyView', () => {
  const transparent = { blend: STRAIGHT_OVER } as const;
  const draw = (
    renderState: MaterialRenderState | undefined,
    overrides: Partial<TransparencyViewDrawInput> = {},
  ): TransparencyViewDrawInput => ({
    materialShaderId: 'forgeax::default-unlit',
    skinned: false,
    renderState,
    fragmentEntry: 'fs_main',
    ...overrides,
  });

  it('falls back to sorted with the missing capability named', () => {
    const resolution = resolveTransparencyView({
      requested: 'weighted-blended',
      rgba16floatRenderable: false,
      draws: [draw(transparent)],
    });
    expect(resolution.inspection).toEqual({
      requested: 'weighted-blended',
      resolved: 'sorted',
      reason: 'capability-absent',
      capability: 'rgba16floatRenderable',
      accumulatedDrawCount: 0,
      sortedDrawCount: 1,
      ineligible: {
        'blend-not-eligible': 0,
        'depth-write-enabled': 0,
        'program-without-oit-output': 0,
      },
    });
    expect(resolution.topology).toBeUndefined();
  });

  it('falls back to sorted with forward-direct-output reason when directOutput is true', () => {
    const resolution = resolveTransparencyView({
      requested: 'weighted-blended',
      rgba16floatRenderable: true,
      directOutput: true,
      draws: [draw(transparent)],
    });
    expect(resolution.inspection).toMatchObject({
      requested: 'weighted-blended',
      resolved: 'sorted',
      reason: 'forward-direct-output',
      accumulatedDrawCount: 0,
      sortedDrawCount: 1,
    });
    expect(resolution.topology).toBeUndefined();
  });

  it('has no reason and no topology under a sorted request or with no draws', () => {
    for (const requested of ['sorted', 'weighted-blended'] as const) {
      const resolution = resolveTransparencyView({
        requested,
        rgba16floatRenderable: true,
        draws: [],
      });
      expect(resolution.inspection.reason).toBeUndefined();
      expect(resolution.inspection.resolved).toBe(requested);
      expect(resolution.inspection.accumulatedDrawCount).toBe(0);
      expect(resolution.topology).toBeUndefined();
    }
  });

  it('classifies mixed eligible and ineligible draws with exact per-reason counts', () => {
    const resolution = resolveTransparencyView({
      requested: 'weighted-blended',
      rgba16floatRenderable: true,
      draws: [
        draw(transparent),
        draw(transparent),
        draw(transparent),
        draw({ blend: ADDITIVE }),
        draw({ blend: STRAIGHT_OVER, depthWriteEnabled: true }),
        draw(transparent, { skinned: true }),
      ],
    });
    expect(resolution.inspection.accumulatedDrawCount).toBe(3);
    expect(resolution.inspection.sortedDrawCount).toBe(3);
    expect(resolution.inspection.ineligible).toEqual({
      'blend-not-eligible': 1,
      'depth-write-enabled': 1,
      'program-without-oit-output': 1,
    });
    expect(resolution.topology).toEqual({ weightedBlended: true, residual: true });
  });
});

describe('Camera.transparency encoding', () => {
  it('maps the two schema values and rejects any other value', () => {
    expect(transparencyFromF32(TRANSPARENCY_SORTED)).toBe('sorted');
    expect(transparencyFromF32(TRANSPARENCY_WEIGHTED_BLENDED)).toBe('weighted-blended');
    for (const invalid of [2, 0.5, -1, Number.NaN]) {
      let caught: unknown;
      try {
        transparencyFromF32(invalid);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CameraError);
      expect(caught).toMatchObject({
        code: 'camera-transparency-invalid',
        detail: { field: 'transparency' },
      });
    }
  });
});
