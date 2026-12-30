import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import type { KernelAssetApi, KernelShaderProgramDesc } from '../contract.js';
import { ok } from '../errors.js';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import type { ShaderProgramId } from '../handles.js';
import {
  addStandardOitCompositePass,
  allocateOitTargets,
  classifyOitMaterial,
  classifyOitTransparentDraw,
  createOitAccumulateColorAttachments,
  createOitAccumulateColorTargets,
  createOitAccumulateDepthStencil,
  createOitCompositeKernelFeature,
  isOitEligibleMaterial,
  OIT_ACCUM_CLEAR,
  OIT_ACCUM_FORMAT,
  OIT_ACCUM_TARGET_NAME,
  OIT_ACCUMULATE_PASS_NAME,
  OIT_ACCUMULATE_WGSL_HELPER,
  OIT_COMPOSITE_BLEND_STATE,
  OIT_COMPOSITE_PASS_NAME,
  OIT_COMPOSITE_WGSL,
  OIT_FRAGMENT_ENTRY,
  OIT_PREMULTIPLIED_FRAGMENT_ENTRY,
  OIT_SHARED_BLEND_STATE,
  OIT_TRANSPARENT_INELIGIBLE_REASONS,
  OIT_WEIGHT_CLEAR,
  OIT_WEIGHT_TARGET_NAME,
  partitionOitTransparentDraws,
  registerOitCompositeShader,
  resolveOitWeightFormat,
} from '../pipeline/features/oit-composite-feature.js';

const OIT_WGSL_SOURCE = readFileSync(
  fileURLToPath(new URL('../../../shader/src/oit.wgsl', import.meta.url)),
  'utf8',
);

const ECS_SUBSYSTEMS_SYNC_SOURCE =
  readFileSync(
    fileURLToPath(new URL('../../../render/src/bridge/feature-syncers.ts', import.meta.url)),
    'utf8',
  ) +
  '\n' +
  readFileSync(fileURLToPath(new URL('../host-bridge/scene-helpers.ts', import.meta.url)), 'utf8');

const STRAIGHT_OVER: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const PREMULTIPLIED_OVER: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
};

const MULTIPLY_BLEND: GPUBlendState = {
  color: { srcFactor: 'dst', dstFactor: 'zero', operation: 'add' },
  alpha: { srcFactor: 'dst-alpha', dstFactor: 'zero', operation: 'add' },
};

const CUSTOM_BLEND: GPUBlendState = {
  color: { srcFactor: 'dst', dstFactor: 'one', operation: 'reverse-subtract' },
  alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
};

function makeMockAssets() {
  let nextId = 1;
  const registered: KernelShaderProgramDesc[] = [];
  const destroyedShaders: number[] = [];
  const createdBuffers: unknown[] = [];

  const assets: KernelAssetApi = {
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
    destroyShaderProgram: (id) => {
      destroyedShaders.push(id as number);
      return ok(undefined);
    },
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  return { assets, registered, destroyedShaders, createdBuffers };
}

// Reference CPU mirror of McGuire-Bavoil eq.(9) + premultiplied-over composite formula.
const OIT_WEIGHT_MIN = 0.01;
const OIT_WEIGHT_MAX = 3000.0;
const OIT_WEIGHT_NUMERATOR = 0.03;
const OIT_WEIGHT_DEPTH_SCALE = 200.0;
const OIT_WEIGHT_BIAS = 0.00001;
const OIT_STORAGE_SCALE = 0.125;

function refDepthWeight(viewDepth: number): number {
  const depth = Math.max(viewDepth, 0) / OIT_WEIGHT_DEPTH_SCALE;
  const depthSq = depth * depth;
  const denom = OIT_WEIGHT_BIAS + depthSq * depthSq;
  return Math.min(Math.max(OIT_WEIGHT_NUMERATOR / denom, OIT_WEIGHT_MIN), OIT_WEIGHT_MAX);
}

function refLinearizeReverseZ(depth: number, near: number, far: number, isOrtho: boolean): number {
  const safeNear = Math.max(near, 1e-4);
  const z = Math.min(Math.max(depth, 0), 1);
  if (isOrtho) {
    const safeFar = Math.max(far, safeNear + 1e-4);
    return Math.max(safeFar - z * (safeFar - safeNear), 0);
  }
  if (far > safeNear && far < 1e30) {
    return z === 0 ? far : safeNear / (z + (1 - z) * (safeNear / far));
  }
  return safeNear / Math.max(z, 1e-6);
}

function refAccumulateAndCompositePremulOver(
  fragments: readonly {
    readonly color: readonly [number, number, number];
    readonly alpha: number;
    readonly viewDepth: number;
  }[],
  background: readonly [number, number, number],
): [number, number, number] {
  let accumR = 0;
  let accumG = 0;
  let accumB = 0;
  let revealage = OIT_ACCUM_CLEAR[3]; // 1.0
  let weightSum = OIT_WEIGHT_CLEAR[0]; // 0.0

  for (const frag of fragments) {
    if (!(frag.alpha > 0)) continue;
    const a = Math.min(frag.alpha, 1);
    const w = a * refDepthWeight(frag.viewDepth) * OIT_STORAGE_SCALE;
    // Shared blend: color ONE+ONE, alpha ZERO+ONE_MINUS_SRC_ALPHA
    accumR += frag.color[0] * a * w;
    accumG += frag.color[1] * a * w;
    accumB += frag.color[2] * a * w;
    revealage *= 1 - a;
    weightSum += a * w;
  }

  if (revealage >= 1.0) return [background[0], background[1], background[2]];
  const coverage = 1.0 - revealage;
  const denom = Math.max(weightSum, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE);
  // Premultiplied composite output blended with (src=one, dst=one-minus-src-alpha):
  const outR = (accumR / denom) * coverage;
  const outG = (accumG / denom) * coverage;
  const outB = (accumB / denom) * coverage;
  return [
    outR + background[0] * (1 - coverage),
    outG + background[1] * (1 - coverage),
    outB + background[2] * (1 - coverage),
  ];
}

describe('WBOIT (#5418) frozen 2-target shared-blend-state contract', () => {
  it('enforces exact target formats, fallback, clear colors, and identical shared blend across both MRTs', () => {
    expect(OIT_ACCUM_TARGET_NAME).toBe('oit-accum');
    expect(OIT_WEIGHT_TARGET_NAME).toBe('oit-weight');
    expect(OIT_ACCUMULATE_PASS_NAME).toBe('standard-oit-accumulate');
    expect(OIT_COMPOSITE_PASS_NAME).toBe('standard-oit-composite');
    expect(OIT_FRAGMENT_ENTRY).toBe('fs_oit');
    expect(OIT_PREMULTIPLIED_FRAGMENT_ENTRY).toBe('fs_oit_premultiplied');

    expect(OIT_ACCUM_FORMAT).toBe('rgba16float');
    expect(OIT_ACCUM_CLEAR).toEqual([0, 0, 0, 1]);
    expect(resolveOitWeightFormat(true)).toBe('r16float');
    expect(resolveOitWeightFormat()).toBe('r16float');
    expect(resolveOitWeightFormat(false)).toBe('rgba16float');
    expect(OIT_WEIGHT_CLEAR).toEqual([0, 0, 0, 0]);

    expect(OIT_SHARED_BLEND_STATE).toEqual({
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    });

    expect(OIT_COMPOSITE_BLEND_STATE).toEqual({
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    });

    // Both MRT color targets share the exact same blend state (WebGL2 legal without OES_draw_buffers_indexed).
    const r16Targets = createOitAccumulateColorTargets(true);
    expect(r16Targets).toHaveLength(2);
    expect(r16Targets[0]).toEqual({ format: 'rgba16float', blendState: OIT_SHARED_BLEND_STATE });
    expect(r16Targets[1]).toEqual({ format: 'r16float', blendState: OIT_SHARED_BLEND_STATE });
    expect(r16Targets[0].blendState).toBe(r16Targets[1].blendState);

    const fallbackTargets = createOitAccumulateColorTargets(false);
    expect(fallbackTargets[0]).toEqual({
      format: 'rgba16float',
      blendState: OIT_SHARED_BLEND_STATE,
    });
    expect(fallbackTargets[1]).toEqual({
      format: 'rgba16float',
      blendState: OIT_SHARED_BLEND_STATE,
    });
    expect(fallbackTargets[0].blendState).toBe(fallbackTargets[1].blendState);

    // Reverse-Z read-only depth state matching depth32float and depth32float-stencil8.
    expect(createOitAccumulateDepthStencil()).toEqual({
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    });
    expect(createOitAccumulateDepthStencil('depth32float-stencil8')).toEqual({
      format: 'depth32float-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    });
  });

  it('classifies OIT-eligible vs sorted-transparent materials and draws accurately', () => {
    // Eligible: standard alpha-blended PBR & Unlit (straight & premultiplied over).
    expect(isOitEligibleMaterial({ transparent: true, alphaMode: 'blend' })).toBe(true);
    expect(isOitEligibleMaterial({ transparent: true, blendMode: 'alpha' })).toBe(true);
    expect(isOitEligibleMaterial({ transparent: true, unlit: true, alphaMode: 'blend' })).toBe(
      true,
    );
    expect(isOitEligibleMaterial({ transparent: true, blendMode: 'premultiplied' })).toBe(true);
    expect(
      classifyOitMaterial({ transparent: true, premultipliedAlpha: true, blendMode: 'alpha' }),
    ).toEqual({ eligible: true, premultiplied: true });
    expect(classifyOitMaterial({ transparent: true, blendState: STRAIGHT_OVER })).toEqual({
      eligible: true,
      premultiplied: false,
    });
    expect(classifyOitMaterial({ transparent: true, blendState: PREMULTIPLIED_OVER })).toEqual({
      eligible: true,
      premultiplied: true,
    });

    // Ineligible: additive, multiplicative, subtractive, custom blend, opaque, masked, alphaToCoverage.
    expect(classifyOitMaterial({ transparent: true, additive: true })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(classifyOitMaterial({ transparent: true, blendMode: 'additive' })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(classifyOitMaterial({ transparent: true, blendMode: 'multiply' })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(classifyOitMaterial({ transparent: true, blendState: ADDITIVE_BLEND })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(classifyOitMaterial({ transparent: true, blendState: MULTIPLY_BLEND })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(classifyOitMaterial({ transparent: true, blendState: CUSTOM_BLEND })).toEqual({
      eligible: false,
      reason: 'blend-not-eligible',
    });
    expect(isOitEligibleMaterial({ transparent: false, alphaMode: 'opaque' })).toBe(false);
    expect(isOitEligibleMaterial({ alphaMode: 'opaque' })).toBe(false);
    expect(isOitEligibleMaterial({ alphaMode: 'mask' })).toBe(false);
    expect(isOitEligibleMaterial({})).toBe(false);
    expect(isOitEligibleMaterial({ transparent: true, noBlending: true })).toBe(false);
    expect(isOitEligibleMaterial({ transparent: true, alphaToCoverage: true })).toBe(false);

    // Ineligible: depthWrite enabled.
    expect(
      classifyOitMaterial({ transparent: true, blendMode: 'alpha', depthWrite: true }),
    ).toEqual({
      eligible: false,
      reason: 'depth-write-enabled',
    });
    expect(
      classifyOitMaterial({
        transparent: true,
        renderState: { blend: STRAIGHT_OVER, depthWriteEnabled: true },
      }),
    ).toEqual({
      eligible: false,
      reason: 'depth-write-enabled',
    });

    // Ineligible: transmission, refraction, decals, custom shader, non-triangle topology, unsupported skinned.
    expect(classifyOitMaterial({ transparent: true, transmission: 0.75 })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, refraction: true })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, decal: true })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, domain: 'decal' })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, customShaderKey: 'custom.water' })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, primitiveTopology: 'line-list' })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    expect(classifyOitMaterial({ transparent: true, skinned: true })).toEqual({
      eligible: false,
      reason: 'program-without-oit-output',
    });
    // Skinned draws are allowed when the pipeline explicitly opts in with WGSL_KERNEL_4BGL_SKINNED_OIT.
    expect(
      classifyOitMaterial({ transparent: true, skinned: true, supportsSkinnedOit: true }),
    ).toEqual({
      eligible: true,
      premultiplied: false,
    });

    // Exhaustive closed-union check against classifyOitTransparentDraw.
    const reasons = [
      classifyOitTransparentDraw({ renderState: { blend: ADDITIVE_BLEND } }),
      classifyOitTransparentDraw({
        renderState: { blend: STRAIGHT_OVER, depthWriteEnabled: true },
      }),
      classifyOitTransparentDraw({
        materialShaderId: 'game::custom',
        renderState: { blend: STRAIGHT_OVER },
      }),
    ].map((r) => (r.eligible ? 'eligible' : r.reason));
    expect(new Set(reasons)).toEqual(new Set(OIT_TRANSPARENT_INELIGIBLE_REASONS));

    // Partitioning separates OIT draws from sorted transparent draws cleanly.
    const draws = [
      { id: 'glass-alpha', mat: { transparent: true, alphaMode: 'blend' as const } },
      { id: 'glow-additive', mat: { transparent: true, blendMode: 'additive' as const } },
      { id: 'refract-crystal', mat: { transparent: true, transmission: 0.8 } },
      { id: 'unlit-fade', mat: { transparent: true, unlit: true, blendMode: 'alpha' as const } },
      { id: 'depth-write', mat: { transparent: true, depthWrite: true } },
    ];
    const partitioned = partitionOitTransparentDraws(draws, (d) => d.mat);
    expect(partitioned.oitDraws.map((d) => d.id)).toEqual(['glass-alpha', 'unlit-fade']);
    expect(partitioned.sortedTransparentDraws.map((d) => d.id)).toEqual([
      'glow-additive',
      'refract-crystal',
      'depth-write',
    ]);
  });

  it('builds authoritative OIT_COMPOSITE_WGSL and OIT_ACCUMULATE_WGSL_HELPER with Reverse-Z weight math parity', () => {
    // Verify canonical oit.wgsl constants match verbatim inside both WGSL snippets.
    for (const match of OIT_WGSL_SOURCE.matchAll(
      /const (OIT_\w+)\s*:\s*f32\s*=\s*([0-9.eE+-]+);/g,
    )) {
      const decl = `const ${match[1]} : f32 = ${match[2]};`;
      expect(OIT_COMPOSITE_WGSL).toContain(decl);
      expect(OIT_ACCUMULATE_WGSL_HELPER).toContain(decl);
    }

    // Composite shader outputs premultiplied (averageColor * coverage, coverage) and stays WebGL2-safe.
    expect(OIT_COMPOSITE_WGSL).toContain('fn vs_oit_composite');
    expect(OIT_COMPOSITE_WGSL).toContain('fn fs_oit_composite');
    expect(OIT_COMPOSITE_WGSL).toContain('var oitAccum : texture_2d<f32>');
    expect(OIT_COMPOSITE_WGSL).toContain('var oitWeight : texture_2d<f32>');
    expect(OIT_COMPOSITE_WGSL).toContain('averageColor * coverage, coverage');
    expect(OIT_COMPOSITE_WGSL).not.toContain('texture_multisampled_2d');

    // Accumulate WGSL helper exposes OitOutput + Reverse-Z infinite-safe oitAccumulate & oitAccumulateProjected.
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('struct OitOutput');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('@location(0) accum : vec4<f32>');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('@location(1) weight : vec4<f32>');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('fn oitDepthWeight(');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('fn oitLinearizeReverseZDepth(');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain('fn oitAccumulateProjected(');
    expect(OIT_ACCUMULATE_WGSL_HELPER).toContain(
      'fn oitAccumulate(litColor : vec3<f32>, alpha : f32, fragDepth : f32) -> OitOutput',
    );

    // Reverse-Z depth linearization: finite perspective, orthographic, and infinite Reverse-Z.
    expect(refLinearizeReverseZ(1.0, 0.1, 100, false)).toBeCloseTo(0.1, 6);
    expect(refLinearizeReverseZ(0.0, 0.1, 100, false)).toBeCloseTo(100, 6);
    expect(refLinearizeReverseZ(1.0, 0.1, 10, true)).toBeCloseTo(0.1, 6);
    expect(refLinearizeReverseZ(0.0, 0.1, 10, true)).toBeCloseTo(10, 6);
    expect(refLinearizeReverseZ(0.5, 0.1, 10, true)).toBeCloseTo(5.05, 6);
    // Infinite far plane (far = 0 or Infinity) never produces NaN/Infinity.
    const infNear = refLinearizeReverseZ(1.0, 0.1, 0, false);
    const infFar = refLinearizeReverseZ(0.0, 0.1, 0, false);
    expect(Number.isFinite(infNear)).toBe(true);
    expect(Number.isFinite(infFar)).toBe(true);
    expect(refDepthWeight(infNear)).toBeGreaterThan(refDepthWeight(infFar));
    expect(refDepthWeight(infFar)).toBe(OIT_WEIGHT_MIN);

    // Reverse-Z infinite-safe 3-arg weight monotonicity: z=1 (near) > z=0.5 > z=0.05 > z=0 (far).
    const revW = (z: number) => refDepthWeight((1 - z) / Math.max(z, 1e-4));
    expect(revW(1.0)).toBeCloseTo(OIT_WEIGHT_MAX, 6);
    expect(revW(0.5)).toBeGreaterThan(revW(0.05));
    expect(revW(0.05)).toBeGreaterThan(revW(0.0));
    expect(revW(0.0)).toBe(OIT_WEIGHT_MIN);

    // Premultiplied-over composite matches exact single-layer alpha-over & is order-independent.
    const bg: readonly [number, number, number] = [0.25, 0.25, 0.25];
    const single = refAccumulateAndCompositePremulOver(
      [{ color: [1, 0.2, 0.1], alpha: 0.6, viewDepth: 4.5 }],
      bg,
    );
    expect(single[0]).toBeCloseTo(1 * 0.6 + 0.25 * 0.4, 6);
    expect(single[1]).toBeCloseTo(0.2 * 0.6 + 0.25 * 0.4, 6);
    expect(single[2]).toBeCloseTo(0.1 * 0.6 + 0.25 * 0.4, 6);

    const layers = [
      { color: [1, 0, 0] as const, alpha: 0.6, viewDepth: 4.2 },
      { color: [0, 1, 0] as const, alpha: 0.5, viewDepth: 5.0 },
      { color: [0, 0, 1] as const, alpha: 0.4, viewDepth: 5.8 },
    ];
    const fwd = refAccumulateAndCompositePremulOver(layers, bg);
    const rev = refAccumulateAndCompositePremulOver([...layers].reverse(), bg);
    expect(rev[0]).toBeCloseTo(fwd[0], 9);
    expect(rev[1]).toBeCloseTo(fwd[1], 9);
    expect(rev[2]).toBeCloseTo(fwd[2], 9);
  });

  it('allocates and resolves 1x, 4x MSAA, and !r16floatRenderable OIT passes with zero eager MSAA compilation', () => {
    const { assets, registered, destroyedShaders, createdBuffers } = makeMockAssets();
    const oit = createOitCompositeKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      r16floatRenderable: true,
    }).unwrap();

    // Zero vertex buffer allocation (CPU 65k-triangle stub retired) & zero eager MSAA shader registration!
    expect(createdBuffers).toHaveLength(0);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      vertexEntryPoint: 'vs_oit_composite',
      fragmentEntryPoint: 'fs_oit_composite',
      colorTargets: [{ format: 'rgba16float', blendState: OIT_COMPOSITE_BLEND_STATE }],
    });
    expect(registered[0]?.sampleCount).toBeUndefined();

    // Verify 4x MSAA resolve graph compilation (`oit-accum-msaa` -> `oit-accum`, `oit-weight-msaa` -> `oit-weight`).
    const msaaBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const hdrColor = msaaBuilder.createTexture('scene-hdr', { format: 'rgba16float' }).unwrap();
    const msaaDepth = msaaBuilder
      .createTexture('scene-depth-msaa', { format: 'depth32float', sampleCount: 4 })
      .unwrap();
    const msaaOitTargets = allocateOitTargets(msaaBuilder, {
      sampleCount: 4,
      r16floatRenderable: true,
    }).unwrap();
    expect(msaaOitTargets.sampleCount).toBe(4);
    expect(msaaOitTargets.weightFormat).toBe('r16float');
    expect(msaaOitTargets.accumResolveTarget).toBe(msaaOitTargets.accum);
    expect(msaaOitTargets.weightResolveTarget).toBe(msaaOitTargets.weight);

    const accumAttachments = createOitAccumulateColorAttachments(msaaOitTargets);
    expect(accumAttachments[0]).toMatchObject({
      target: msaaOitTargets.accumAttachment,
      resolveTarget: msaaOitTargets.accum,
      loadOp: 'clear',
      storeOp: 'discard',
      clearColor: [0, 0, 0, 1],
    });
    expect(accumAttachments[1]).toMatchObject({
      target: msaaOitTargets.weightAttachment,
      resolveTarget: msaaOitTargets.weight,
      loadOp: 'clear',
      storeOp: 'discard',
      clearColor: [0, 0, 0, 0],
    });

    // Seed scene color/depth and run accumulate -> composite through the real graph compiler.
    msaaBuilder
      .addRasterPass('opaque-seed', {
        colorAttachments: [{ target: hdrColor, loadOp: 'clear', storeOp: 'store' }],
        depthAttachment: { target: msaaDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode: () => {},
      })
      .unwrap();
    msaaBuilder
      .addRasterPass(OIT_ACCUMULATE_PASS_NAME, {
        colorAttachments: accumAttachments,
        depthAttachment: {
          target: msaaDepth,
          loadOp: 'load',
          storeOp: 'store',
          readOnly: true,
        },
        encode: () => {},
      })
      .unwrap();

    const compShader = registerOitCompositeShader(assets, { hdrFormat: 'rgba16float' }).unwrap();
    addStandardOitCompositePass(msaaBuilder, {
      accum: msaaOitTargets.accum,
      weight: msaaOitTargets.weight,
      targetColor: hdrColor,
      compositeShader: compShader,
    }).unwrap();

    const compiledMsaa = msaaBuilder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const msaaInfo = compiledMsaa.inspect();
    const resByName = new Map(msaaInfo.resources.map((r) => [r.name, r]));
    expect(resByName.get('oit-accum')).toMatchObject({ format: 'rgba16float', sampleCount: 1 });
    expect(resByName.get('oit-weight')).toMatchObject({ format: 'r16float', sampleCount: 1 });
    expect(resByName.get('oit-accum-msaa')).toMatchObject({
      format: 'rgba16float',
      sampleCount: 4,
    });
    expect(resByName.get('oit-weight-msaa')).toMatchObject({ format: 'r16float', sampleCount: 4 });
    expect(
      msaaInfo.dependencies.some(
        (d) =>
          d.kind === 'RAW' &&
          d.resource === 'oit-accum' &&
          d.fromPass === OIT_ACCUMULATE_PASS_NAME &&
          d.toPass === OIT_COMPOSITE_PASS_NAME,
      ),
    ).toBe(true);
    expect(
      msaaInfo.dependencies.some(
        (d) =>
          d.kind === 'RAW' &&
          d.resource === 'oit-weight' &&
          d.fromPass === OIT_ACCUMULATE_PASS_NAME &&
          d.toPass === OIT_COMPOSITE_PASS_NAME,
      ),
    ).toBe(true);

    // Verify !r16floatRenderable fallback allocates `rgba16float` for `oit-weight`.
    const fallbackBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const fallbackOit = allocateOitTargets(fallbackBuilder, {
      sampleCount: 1,
      r16floatRenderable: false,
    }).unwrap();
    expect(fallbackOit.weightFormat).toBe('rgba16float');
    expect(fallbackOit.weight.format).toBe('rgba16float');

    // Feature gracefully no-ops when no OIT targets are published in `targets.extras`.
    const noopBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const noopColor = noopBuilder.createTexture('scene-hdr', { format: 'rgba16float' }).unwrap();
    const noopTargets = createPipelineTargets({ sceneColor: noopColor, outputTarget: noopColor });
    expect(oit.feature.install(noopBuilder, noopTargets).ok).toBe(true);
    expect(
      noopBuilder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect()
        .passes.some((p) => p.name.includes('oit')),
    ).toBe(false);

    // Feature wires `kernel.oit.composite` when `oit-accum` and `oit-weight` are published,
    // and lazily compiles a matching variant (e.g., 4x MSAA or different HDR format) on demand.
    const wiredBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const wiredMsaa = wiredBuilder
      .createTexture('scene-msaa', { format: 'rgba16float', sampleCount: 4 })
      .unwrap();
    const wiredOit = allocateOitTargets(wiredBuilder, { sampleCount: 4 }).unwrap();
    wiredBuilder
      .addRasterPass('opaque-msaa-seed', {
        colorAttachments: [{ target: wiredMsaa, loadOp: 'clear', storeOp: 'store' }],
        encode: () => {},
      })
      .unwrap();
    wiredBuilder
      .addRasterPass(OIT_ACCUMULATE_PASS_NAME, {
        colorAttachments: createOitAccumulateColorAttachments(wiredOit),
        encode: () => {},
      })
      .unwrap();
    const wiredTargets = createPipelineTargets({
      sceneColor: wiredMsaa,
      outputTarget: wiredMsaa,
      extras: {
        msaaColor: wiredMsaa,
        [OIT_ACCUM_TARGET_NAME]: wiredOit.accum,
        [OIT_WEIGHT_TARGET_NAME]: wiredOit.weight,
      },
    });
    const shadersBeforeLazyMsaa = registered.length;
    expect(oit.feature.install(wiredBuilder, wiredTargets).ok).toBe(true);
    expect(registered.length).toBe(shadersBeforeLazyMsaa + 1);
    expect(registered[registered.length - 1]?.sampleCount).toBe(4);
    const compiledWired = wiredBuilder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    expect(compiledWired.inspect().passes.map((p) => p.name)).toContain('kernel.oit.composite');

    // State lifecycle & clean disposal of all registered shaders (1x + lazy 4x).
    oit.setState({ enabled: true, eligibleCount: 3, r16floatRenderable: false });
    expect(oit.getState()).toMatchObject({
      enabled: true,
      eligibleCount: 3,
      r16floatRenderable: false,
    });
    oit.clear();
    expect(oit.getState()).toMatchObject({ enabled: false, eligibleCount: 0 });

    oit.dispose();
    expect(destroyedShaders).toContain(oit.compositeShader as number);
    expect(destroyedShaders.length).toBe(2);
  });

  it('retires CPU 65k-triangle mesh flattening in ecs-subsystems-sync.ts', () => {
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).not.toContain('appendWorldTrianglesForOit');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).not.toContain('accumulateClaimedTriangles');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).not.toContain('meshAttributeWindow');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).not.toContain('OIT_VERTEX_FLOATS');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).not.toContain('setTriangles');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).toContain('classifyOitTransparentDraw');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).toContain('resolveOitWeightFormat');
    expect(ECS_SUBSYSTEMS_SYNC_SOURCE).toContain('setState');
  });
});
