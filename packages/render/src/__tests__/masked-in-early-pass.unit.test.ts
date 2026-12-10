import {
  createKernelStandardPipeline,
  KernelRenderGraphBuilder,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
  LAYOUT_FAMILY_SCENE_4BGL,
  PASS_TAG_FORWARD_OPAQUE,
  packPsoKeyInto,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_COMPARE_HI,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_LESS,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_SEEDED_EQUAL,
} from '@forgeax/engine-render-kernel';
import type { MaterialRenderState } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { materialAlphaMask } from '../material-alpha-mask';
import {
  materialDepthStencil,
  seededDepthMasked,
  seededDepthRenderState,
} from '../material-render-state';

describe('alpha test only in the depth prepass (UE r.EarlyZPassOnlyMaterialMasking)', () => {
  it('classifies alpha-masked materials solely from positive alphaCutoff or alphaHash > 0.5', () => {
    expect(materialAlphaMask(undefined)).toBe(false);
    expect(materialAlphaMask({})).toBe(false);
    expect(materialAlphaMask({ alphaCutoff: 0, alphaHash: 0 })).toBe(false);
    expect(materialAlphaMask({ alphaCutoff: 0, alphaHash: 0.5 })).toBe(false);
    expect(materialAlphaMask({ alphaCutoff: 0.5 })).toBe(true);
    expect(materialAlphaMask({ alphaHash: 1 })).toBe(true);
    expect(materialAlphaMask({ alphaHash: 0.51 })).toBe(true);
  });

  it('promotes seeded masked writers to Reverse-Z equal with depthWriteEnabled: false', () => {
    const seededOpaque = seededDepthRenderState(undefined, false);
    expect(seededOpaque).toMatchObject({ depthCompare: 'less-equal', depthWriteEnabled: false });
    expect(materialDepthStencil('depth32float-stencil8', seededOpaque)).toMatchObject({
      depthCompare: 'greater-equal',
      depthWriteEnabled: false,
    });

    const seededMasked = seededDepthRenderState(undefined, true);
    expect(seededMasked).toMatchObject({ depthCompare: 'equal', depthWriteEnabled: false });
    expect(materialDepthStencil('depth32float-stencil8', seededMasked)).toMatchObject({
      depthCompare: 'equal',
      depthWriteEnabled: false,
    });
    expect(seededDepthMasked(undefined, true)).toBe(true);
    expect(seededDepthMasked({}, true)).toBe(true);
  });

  it('keeps non-seeded, authored-equal, and non-depth-writing draws out of the EZPMM branch', () => {
    // Opaque draw is never treated as masked-seeded.
    expect(seededDepthMasked(undefined, false)).toBe(false);
    expect(seededDepthMasked({}, false)).toBe(false);

    // An authored `equal` is not a default-depth writer seeded by the prepass.
    const authoredEqual: MaterialRenderState = { depthCompare: 'equal', depthWriteEnabled: false };
    expect(seededDepthMasked(authoredEqual, true)).toBe(false);
    expect(seededDepthRenderState(authoredEqual, true)).toBe(authoredEqual);

    // A no-write material did not write depth in the prepass.
    const noWrite: MaterialRenderState = { depthWriteEnabled: false };
    expect(seededDepthMasked(noWrite, true)).toBe(false);
    expect(seededDepthRenderState(noWrite, true)).toMatchObject({
      depthCompare: 'less-equal',
      depthWriteEnabled: false,
    });

    // Explicit `less-equal` or `always` preserves its non-masked behavior.
    const lessEqual: MaterialRenderState = { depthCompare: 'less-equal', depthWriteEnabled: true };
    expect(seededDepthMasked(lessEqual, true)).toBe(false);
    expect(seededDepthRenderState(lessEqual, true)).toMatchObject({
      depthCompare: 'less-equal',
      depthWriteEnabled: false,
    });

    const always: MaterialRenderState = { depthCompare: 'always', depthWriteEnabled: true };
    expect(seededDepthMasked(always, true)).toBe(false);
    expect(seededDepthRenderState(always, true)).toBe(always);
  });

  it('encodes 3-bit Reverse-Z depthCompare and EZPMM seeded-equal bits without bit collisions', () => {
    const compareValues = [
      RENDER_STATE_DEPTH_LESS_EQUAL,
      RENDER_STATE_DEPTH_GREATER_EQUAL,
      RENDER_STATE_DEPTH_LESS,
      RENDER_STATE_DEPTH_ALWAYS,
      RENDER_STATE_DEPTH_EQUAL,
      RENDER_STATE_DEPTH_GREATER,
    ];
    expect(new Set(compareValues).size).toBe(compareValues.length);
    // Bit 7 (`RENDER_STATE_DEPTH_COMPARE_HI`) distinguishes `equal` and `greater` without shifting bits 0..6.
    expect(RENDER_STATE_DEPTH_EQUAL & RENDER_STATE_DEPTH_COMPARE_HI).toBe(
      RENDER_STATE_DEPTH_COMPARE_HI,
    );
    expect(RENDER_STATE_DEPTH_GREATER & RENDER_STATE_DEPTH_COMPARE_HI).toBe(
      RENDER_STATE_DEPTH_COMPARE_HI,
    );
    expect(RENDER_STATE_DEPTH_WRITE).toBe(1);
    expect(RENDER_STATE_SEEDED_EQUAL & RENDER_STATE_ALPHA_TO_COVERAGE).toBe(0);
    expect(RENDER_STATE_SEEDED_EQUAL & RENDER_STATE_DEPTH_EQUAL).toBe(0);

    // Seeded masked BasePass PSO key (Equal, no depth write) is distinct from unseeded masked (GreaterEqual + write)
    // and seeded opaque (GreaterEqual, no write).
    const unseededMasked = new Uint32Array(4);
    const seededOpaque = new Uint32Array(4);
    const seededMasked = new Uint32Array(4);
    packPsoKeyInto(
      unseededMasked,
      0,
      10,
      1,
      2,
      PASS_TAG_FORWARD_OPAQUE,
      LAYOUT_FAMILY_SCENE_4BGL,
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_DEPTH_WRITE | RENDER_STATE_CULL_BACK,
      0,
    );
    packPsoKeyInto(
      seededOpaque,
      0,
      10,
      1,
      2,
      PASS_TAG_FORWARD_OPAQUE,
      LAYOUT_FAMILY_SCENE_4BGL,
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK,
      0,
    );
    packPsoKeyInto(
      seededMasked,
      0,
      10,
      1,
      2,
      PASS_TAG_FORWARD_OPAQUE,
      LAYOUT_FAMILY_SCENE_4BGL,
      RENDER_STATE_DEPTH_EQUAL | RENDER_STATE_CULL_BACK,
      0,
    );
    expect(Array.from(seededMasked)).not.toEqual(Array.from(unseededMasked));
    expect(Array.from(seededMasked)).not.toEqual(Array.from(seededOpaque));
  });

  it('wires Forward opaque to load prepass-seeded scene depth when forwardPrepass is active', () => {
    const topology: KernelStandardGraphTopology = {
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      forwardPrepass: true,
      prepassMode: 'single-sample',
      supportsScene4Bgl: true,
      supportsCompute: true,
      supportsDepth32FloatStencil8: true,
      hasShadowLight: false,
      shadowAtlasDim: 512,
      hasSkybox: false,
      hasTransparent: false,
      aoEnabled: true,
      bloomEnabled: false,
      fxaaEnabled: false,
    };
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    createKernelStandardPipeline(topology).build(builder, []).unwrap();
    const info = builder
      .compile({ surfaceSize: { width: 320, height: 180 } })
      .unwrap()
      .inspect();

    const prepass = info.passes.find(
      (p) => p.name === 'standard-scene-surface-data' || p.name === 'standard-depth-prepass',
    );
    const opaque = info.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(prepass).toBeDefined();
    expect(prepass?.colorAttachments).toEqual([]);
    expect(prepass?.depthAttachment?.loadOp).toBe('clear');
    expect(opaque).toBeDefined();
    expect(opaque?.depthAttachment?.loadOp).toBe('load');
    expect(opaque?.depthAttachment?.target).toBe(prepass?.depthAttachment?.target);
  });
});
