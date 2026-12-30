import {
  addDeferredForwardOpaquePass,
  addDeferredGBufferPass,
} from '@forgeax/engine-shader/feature-deferred';
import type {
  KernelStandardMaterialInput,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addForwardScreenShadowOpaquePass,
  addOpaqueScenePass,
  addTransparentScenePass,
  addUnifiedDepthPrepass,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  DRAW_FLAG_DYNAMIC_ONLY,
  DRAW_FLAG_GPU_DRIVEN,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_OCCLUSION_CANDIDATES,
  DRAW_FLAG_OCCLUSION_INDIRECT,
  DRAW_FLAG_SEEDED_DEPTH,
  DRAW_FLAG_SHADOW_CASTER_ONLY,
  DRAW_FLAG_SORT_BY_QUEUE,
  DRAW_FLAG_STATIC_ONLY,
} from '../command-stream.js';
import { ok } from '../errors.js';
import type { KernelGraphRasterPassDesc, KernelGraphTextureHandle } from '../graph/types.js';
import type { ShaderProgramId } from '../handles.js';
import {
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
} from '../pipeline/shaders.js';
import {
  computeMaterialRenderStateBits,
  type MaterialPrograms,
  resolveMaterialShaderProgram,
} from '../pipeline/standard-renderer-resources.js';
import {
  LAYOUT_FAMILY_SCENE_4BGL,
  PASS_TAG_DEPTH_PREPASS,
  PASS_TAG_FORWARD_OPAQUE,
  packPsoKeyInto,
  packRenderStateStencilRef,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_COMPARE_HI,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_LESS,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_HAS_STENCIL_REF,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  RENDER_STATE_SEEDED_EQUAL,
  RENDER_STATE_STENCIL_REF_MASK,
  RENDER_STATE_STENCIL_REF_SHIFT,
} from '../pso-key.js';

interface RecordedDrawRenderers {
  readonly passTag: number;
  readonly drawFlags: number;
  readonly queueMin: number;
  readonly queueMax: number;
  readonly overrideShader?: ShaderProgramId | undefined;
}

function captureRasterPassEncode(
  registerPass: (builder: {
    addRasterPass: (
      name: string,
      desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>,
    ) => ReturnType<typeof ok<void>>;
  }) => unknown,
): KernelGraphRasterPassDesc<KernelStandardPipelineFrame> {
  let captured: KernelGraphRasterPassDesc<KernelStandardPipelineFrame> | undefined;
  registerPass({
    addRasterPass(_name, desc) {
      captured = desc;
      return ok(undefined);
    },
  });
  if (captured === undefined) throw new Error('Expected addRasterPass to be called');
  return captured;
}

function runCapturedEncode(
  desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>,
  frame: KernelStandardPipelineFrame,
): RecordedDrawRenderers[] {
  const draws: RecordedDrawRenderers[] = [];
  const mockPass = {
    setViewport() {},
    setScissor() {},
    setStencilReference() {},
    setShaderPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    drawIndexedIndirect() {},
    drawFullscreen() {},
    drawOcclusionRetest() {},
    drawRenderers(call: RecordedDrawRenderers) {
      draws.push(call);
    },
  };
  desc.encode(
    mockPass as unknown as Parameters<typeof desc.encode>[0],
    frame,
    {} as Parameters<typeof desc.encode>[2],
  );
  return draws;
}

function makeBaseFrame(
  overrides: Partial<KernelStandardPipelineFrame> = {},
): KernelStandardPipelineFrame {
  return {
    supportsScene4Bgl: true,
    skipScene4BglDraw: false,
    camera: { cullMask: 0xffff_ffff },
    hasMaterialClipping: false,
    mainCullId: 0,
    viewUniformOffset: 0,
    viewUniformLength: 256,
    shadowBindSet: 0,
    overrideShaderId: 0,
    skinnedObjectCount: 0,
    customOpaqueDraws: [],
    customTransparentDraws: [],
    customShadowQueues: [],
    fallbackDraws: [],
    seededDepth: false,
    seededMaskedPrepass: false,
    hasAlphaToCoverage: false,
    shaders: {
      pbrOpaque: 101 as ShaderProgramId,
      skinnedPbrOpaque: 102 as ShaderProgramId,
      pbrForwardSunShadow: 103 as ShaderProgramId,
      depthPositionOnly: 201 as ShaderProgramId,
      depthPrepass: 202 as ShaderProgramId,
      depthPrepassMasked: 203 as ShaderProgramId,
      depthPrepassSkinned: 204 as ShaderProgramId,
      depthPrepassMaskedSkinned: 205 as ShaderProgramId,
      forwardScreenShadowReceiver: 301 as ShaderProgramId,
    },
    ...overrides,
  } as unknown as KernelStandardPipelineFrame;
}

describe('Deferred opaque material ownership', () => {
  it('draws custom rigid and skinned surfaces exactly once across GBuffer and forward shading', () => {
    const color = { id: 1, format: 'rgba16float' } as KernelGraphTextureHandle;
    const depth = { id: 2, format: 'depth32float' } as KernelGraphTextureHandle;
    const gbuffer = captureRasterPassEncode((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        color,
        depth,
        { normalPacked: color, specular: color, albedo: color } as Parameters<
          typeof addDeferredGBufferPass
        >[3],
        false,
        false,
        true,
      ),
    );
    const forward = captureRasterPassEncode((b) =>
      addDeferredForwardOpaquePass(
        b as unknown as Parameters<typeof addDeferredForwardOpaquePass>[0],
        color,
        depth,
        undefined,
        false,
      ),
    );
    const shaderId = 401 as ShaderProgramId;
    const frame = makeBaseFrame({
      skinnedObjectCount: 2,
      customScreenShadowQueues: [
        { queue: 2351 },
        { queue: 2471, skinned: true },
        { queue: 2473, skinned: true },
      ],
      customShadowQueues: [
        { queue: 2474, shaderId, skinned: true, forwardOnlyInDeferred: true },
        { queue: 2475, shaderId },
      ],
      customGBufferQueues: [
        { queue: 2472, shaderId, skinned: true },
        { queue: 2473, shaderId, skinned: true },
      ],
      customDeferredGbufferQueues: [{ queue: 2472, shaderId, skinned: true }],
    });
    const gbufferDraws = runCapturedEncode(gbuffer, frame);
    const forwardDraws = runCapturedEncode(forward, frame);
    const covering = (queue: number) => (draw: RecordedDrawRenderers) =>
      draw.queueMin <= queue && queue <= draw.queueMax;
    for (const queue of [2351, 2471, 2473, 2474]) {
      expect(gbufferDraws.filter(covering(queue)), String(queue)).toHaveLength(0);
      const draws = forwardDraws.filter(covering(queue));
      expect(draws, String(queue)).toHaveLength(1);
      expect(draws[0]?.overrideShader).toBeUndefined();
    }
    for (const queue of [2460, 2472, 2475]) {
      expect(gbufferDraws.filter(covering(queue)), String(queue)).toHaveLength(1);
      expect(forwardDraws.filter(covering(queue)), String(queue)).toHaveLength(0);
    }
    expect(gbufferDraws.find(covering(2472))?.overrideShader).toBe(shaderId);
  });
});

describe('Predepth render-state bits, DRAW_FLAG_SEEDED_DEPTH, and EZPMM shader selection (C-P0-3)', () => {
  it('encodes extended 3-bit depthCompare, blend modes, A2C, SeededEqual, FrontFaceCw, and stencilRef without bit collisions', () => {
    // Legacy bits 0..6 preserved verbatim; extended bits occupy 7..13 & 16..23.
    expect(RENDER_STATE_DEPTH_WRITE).toBe(1 << 0);
    expect(RENDER_STATE_DEPTH_LESS_EQUAL).toBe(0 << 1);
    expect(RENDER_STATE_DEPTH_GREATER_EQUAL).toBe(1 << 1);
    expect(RENDER_STATE_DEPTH_LESS).toBe(2 << 1);
    expect(RENDER_STATE_DEPTH_ALWAYS).toBe(3 << 1);
    expect(RENDER_STATE_DEPTH_COMPARE_HI).toBe(1 << 7);
    expect(RENDER_STATE_DEPTH_EQUAL).toBe((0 << 1) | (1 << 7));
    expect(RENDER_STATE_DEPTH_GREATER).toBe((1 << 1) | (1 << 7));
    expect(RENDER_STATE_PREMULTIPLIED_BLEND).toBe(1 << 8);
    expect(RENDER_STATE_MULTIPLICATIVE_BLEND).toBe(1 << 9);
    expect(RENDER_STATE_ALPHA_TO_COVERAGE).toBe(1 << 10);
    expect(RENDER_STATE_SEEDED_EQUAL).toBe(1 << 11);
    expect(RENDER_STATE_FRONT_FACE_CW).toBe(1 << 12);
    expect(RENDER_STATE_HAS_STENCIL_REF).toBe(1 << 13);

    const base: KernelStandardMaterialInput = { key: 'mat' };

    // Depth compare modes (`equal`, `greater`, `greater-equal`, `less`, `less-equal`, `always`) + depthTest:false override.
    expect(
      computeMaterialRenderStateBits({ ...base, depthCompare: 'equal' }, false, false, false),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_EQUAL | RENDER_STATE_CULL_BACK);
    expect(
      computeMaterialRenderStateBits({ ...base, depthCompare: 'greater' }, false, false, false),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER | RENDER_STATE_CULL_BACK);
    expect(
      computeMaterialRenderStateBits({ ...base, depthCompare: 'less' }, false, false, false),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_LESS | RENDER_STATE_CULL_BACK);
    expect(
      computeMaterialRenderStateBits({ ...base, depthCompare: 'less-equal' }, false, false, false),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_LESS_EQUAL | RENDER_STATE_CULL_BACK);
    expect(
      computeMaterialRenderStateBits(
        { ...base, depthCompare: 'equal', depthTest: false },
        false,
        false,
        false,
      ),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_ALWAYS | RENDER_STATE_CULL_BACK);

    // Blend modes: premultiplied, multiplicative, additive, alpha, and noBlending override.
    expect(
      computeMaterialRenderStateBits({ ...base, blendMode: 'premultiplied' }, true, false, false),
    ).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_PREMULTIPLIED_BLEND | RENDER_STATE_CULL_BACK,
    );
    expect(
      computeMaterialRenderStateBits({ ...base, premultipliedAlpha: true }, true, false, false),
    ).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_PREMULTIPLIED_BLEND | RENDER_STATE_CULL_BACK,
    );
    expect(
      computeMaterialRenderStateBits({ ...base, blendMode: 'multiply' }, true, false, false),
    ).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_MULTIPLICATIVE_BLEND | RENDER_STATE_CULL_BACK,
    );
    expect(computeMaterialRenderStateBits(base, true, true, false)).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_ADDITIVE_BLEND | RENDER_STATE_CULL_BACK,
    );
    expect(computeMaterialRenderStateBits(base, true, false, false)).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_ALPHA_BLEND | RENDER_STATE_CULL_BACK,
    );
    expect(
      computeMaterialRenderStateBits(
        { ...base, blendMode: 'premultiplied', noBlending: true },
        true,
        false,
        false,
      ),
    ).toBe(RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK);

    // AlphaToCoverage, FrontFaceCw, and Cull modes.
    expect(
      computeMaterialRenderStateBits(
        { ...base, alphaToCoverage: true, frontFace: 'cw', cullMode: 'front' },
        false,
        false,
        false,
      ),
    ).toBe(
      RENDER_STATE_DEPTH_WRITE |
        RENDER_STATE_DEPTH_GREATER_EQUAL |
        RENDER_STATE_CULL_FRONT |
        RENDER_STATE_ALPHA_TO_COVERAGE |
        RENDER_STATE_FRONT_FACE_CW,
    );
    expect(
      computeMaterialRenderStateBits({ ...base, doubleSided: true }, false, false, false),
    ).toBe(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_NONE);

    // SeededEqual planner metadata: ONLY on non-transparent depth-writing masked / alphaHash / clipped materials.
    const maskedBits = computeMaterialRenderStateBits(base, false, false, true);
    expect((maskedBits & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);

    const alphaHashBits = computeMaterialRenderStateBits(
      { ...base, alphaHash: true },
      false,
      false,
      false,
    );
    expect((alphaHashBits & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);

    const clippedBits = computeMaterialRenderStateBits(
      { ...base, clippingPlanes: [[0, 1, 0, 0]] },
      false,
      false,
      false,
    );
    expect((clippedBits & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);

    // Pure opaque, transparent, and depthWrite:false MUST NOT set RENDER_STATE_SEEDED_EQUAL.
    expect(
      computeMaterialRenderStateBits(base, false, false, false) & RENDER_STATE_SEEDED_EQUAL,
    ).toBe(0);
    expect(
      computeMaterialRenderStateBits(base, true, false, true) & RENDER_STATE_SEEDED_EQUAL,
    ).toBe(0);
    expect(
      computeMaterialRenderStateBits({ ...base, depthWrite: false }, false, false, true) &
        RENDER_STATE_SEEDED_EQUAL,
    ).toBe(0);

    // packRenderStateStencilRef: unsigned 8-bit packing in bits 16..23 + HAS_STENCIL_REF bit 13.
    expect(packRenderStateStencilRef(0)).toBe(RENDER_STATE_HAS_STENCIL_REF);
    expect(packRenderStateStencilRef(42)).toBe(
      (RENDER_STATE_HAS_STENCIL_REF | (42 << RENDER_STATE_STENCIL_REF_SHIFT)) >>> 0,
    );
    expect(packRenderStateStencilRef(0x1ff)).toBe(
      (RENDER_STATE_HAS_STENCIL_REF | (0xff << RENDER_STATE_STENCIL_REF_SHIFT)) >>> 0,
    );
    const withStencil = computeMaterialRenderStateBits(
      {
        ...base,
        depthCompare: 'equal',
        frontFace: 'cw',
        alphaToCoverage: true,
        stencilRef: 173,
      },
      false,
      false,
      true,
    );
    expect((withStencil & RENDER_STATE_HAS_STENCIL_REF) !== 0).toBe(true);
    expect((withStencil & RENDER_STATE_STENCIL_REF_MASK) >>> RENDER_STATE_STENCIL_REF_SHIFT).toBe(
      173,
    );
    expect((withStencil & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);
    expect((withStencil & RENDER_STATE_FRONT_FACE_CW) !== 0).toBe(true);
    expect((withStencil & RENDER_STATE_ALPHA_TO_COVERAGE) !== 0).toBe(true);

    // packPsoKeyInto round-trips all 32 renderStateBits (including bits 16..23) cleanly.
    const words = new Uint32Array(4);
    packPsoKeyInto(
      words,
      0,
      77,
      1,
      2,
      PASS_TAG_FORWARD_OPAQUE,
      LAYOUT_FAMILY_SCENE_4BGL,
      withStencil,
      3,
    );
    const unpackedBits = (((words[2] ?? 0) >>> 16) | (((words[3] ?? 0) & 0xffff) << 16)) >>> 0;
    expect(unpackedBits).toBe(withStencil);
  });

  it('keeps DRAW_FLAG_SEEDED_DEPTH distinct from all other draw flags and emits it only on seeded opaque passes', () => {
    expect(DRAW_FLAG_SEEDED_DEPTH).toBe(1 << 8);
    const otherFlags =
      DRAW_FLAG_INSTANCING |
      DRAW_FLAG_GPU_DRIVEN |
      DRAW_FLAG_SHADOW_CASTER_ONLY |
      DRAW_FLAG_SORT_BY_QUEUE |
      DRAW_FLAG_STATIC_ONLY |
      DRAW_FLAG_DYNAMIC_ONLY |
      DRAW_FLAG_OCCLUSION_CANDIDATES |
      DRAW_FLAG_OCCLUSION_INDIRECT;
    expect(DRAW_FLAG_SEEDED_DEPTH & otherFlags).toBe(0);

    const colorHandle = { id: 1, name: 'color', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depthHandle = {
      id: 2,
      name: 'depth',
      format: 'depth32float',
    } as KernelGraphTextureHandle;
    const shadowMaskHandle = {
      id: 3,
      name: 'forward-directional-shadow',
      format: 'r8unorm',
    } as KernelGraphTextureHandle;

    const opaquePass = captureRasterPassEncode((b) =>
      addOpaqueScenePass(
        b as unknown as Parameters<typeof addOpaqueScenePass>[0],
        [colorHandle],
        undefined,
        false,
        depthHandle,
        undefined,
        false,
        false,
        false,
        false,
        false,
        undefined,
        undefined,
        true,
      ),
    );
    const unseededDraws = runCapturedEncode(opaquePass, makeBaseFrame({ seededDepth: false }));
    expect(unseededDraws).toHaveLength(1);
    expect((unseededDraws[0]?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH).toBe(0);

    const seededDraws = runCapturedEncode(
      opaquePass,
      makeBaseFrame({ seededDepth: true, seededMaskedPrepass: false }),
    );
    expect(seededDraws).toHaveLength(1);
    expect((seededDraws[0]?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH).toBe(DRAW_FLAG_SEEDED_DEPTH);

    // Transparent pass must never set DRAW_FLAG_SEEDED_DEPTH even if frame.seededDepth is true.
    const transparentPass = captureRasterPassEncode((b) =>
      addTransparentScenePass(
        b as unknown as Parameters<typeof addTransparentScenePass>[0],
        [colorHandle],
        undefined,
        false,
        depthHandle,
        undefined,
        false,
        false,
      ),
    );
    const transDraws = runCapturedEncode(transparentPass, makeBaseFrame({ seededDepth: true }));
    expect(transDraws).toHaveLength(1);
    expect((transDraws[0]?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH).toBe(0);

    // Forward screen-shadow opaque pass always runs after depth prepass and emits DRAW_FLAG_SEEDED_DEPTH.
    const fssOpaquePass = captureRasterPassEncode((b) =>
      addForwardScreenShadowOpaquePass(
        b as unknown as Parameters<typeof addForwardScreenShadowOpaquePass>[0],
        [colorHandle],
        undefined,
        depthHandle,
        undefined,
        shadowMaskHandle,
        false,
        false,
      ),
    );
    const fssDraws = runCapturedEncode(fssOpaquePass, makeBaseFrame({ seededDepth: true }));
    expect(fssDraws.length).toBeGreaterThanOrEqual(2);
    for (const d of fssDraws) {
      expect(d.drawFlags & DRAW_FLAG_SEEDED_DEPTH).toBe(DRAW_FLAG_SEEDED_DEPTH);
    }
  });

  it('selects non-discard EZPMM BasePass shaders for masked queues when seeded by masked depth prepass, and keeps discard when ineligible', () => {
    // Static WGSL discard contract: opaque variants have zero discard; masked prepass & full PBR retain discard.
    expect(WGSL_KERNEL_4BGL_PBR_OPAQUE).not.toMatch(/\bdiscard\s*;/);
    expect(WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED).not.toMatch(/\bdiscard\s*;/);
    expect(WGSL_KERNEL_4BGL_PBR).toMatch(/\bdiscard\s*;/);
    expect(WGSL_KERNEL_4BGL_PBR_SKINNED).toMatch(/\bdiscard\s*;/);
    expect(WGSL_FORWARD_DEPTH_PREPASS_MASKED).toMatch(/\bdiscard\s*;/);
    expect(WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED).toMatch(/\bdiscard\s*;/);

    // Material shader selection: pure opaque gets no-discard program; alpha-masked/hash/A2C/clipped keep discard.
    const matPrograms = {
      pbr: 10 as ShaderProgramId,
      pbrOpaque: 11 as ShaderProgramId,
      standardOnlyOpaque: 17 as ShaderProgramId,
      skinnedStandardOnlyOpaque: 18 as ShaderProgramId,
      skinnedPbr: 12 as ShaderProgramId,
      skinnedPbrOpaque: 13 as ShaderProgramId,
      lineList: 14 as ShaderProgramId,
      lineStrip: 15 as ShaderProgramId,
      points: 16 as ShaderProgramId,
    } as unknown as MaterialPrograms;
    expect(resolveMaterialShaderProgram({ key: 'op' }, undefined, matPrograms, true)).toEqual({
      shaderProgramId: 17,
      skinned: false,
    });
    expect(
      resolveMaterialShaderProgram({ key: 'sk', skinned: true }, undefined, matPrograms, true),
    ).toEqual({
      shaderProgramId: 18,
      skinned: true,
    });
    // Pass ownership does not add any material layers. Conversely, a surface
    // might fit the GBuffer and still require a different lighting model.
    expect(
      resolveMaterialShaderProgram(
        { key: 'forward-only', forwardOnlyInDeferred: true },
        undefined,
        matPrograms,
        true,
      ).shaderProgramId,
    ).toBe(17);
    expect(
      resolveMaterialShaderProgram(
        { key: 'skin', shadingModel: 'subsurface-profile' },
        undefined,
        matPrograms,
        true,
      ).shaderProgramId,
    ).toBe(11);
    for (const layer of [
      { clearcoat: 0.4 },
      { clearcoatEnabled: true, clearcoat: 0 },
      { shadingModel: 'clear-coat' as const, clearcoat: 0 },
      { anisotropyStrength: 0.5 },
      { extendedMaps: { sheenColorTexture: { textureKey: 'sheen' } } },
      { sheen: 0.2 },
      { anisotropy: -0.5 },
      { transmission: 0.5 },
      { iridescence: 0.3 },
      { clearcoatTextureKey: 'coat-map' },
    ]) {
      for (const skinned of [false, true]) {
        const picked = resolveMaterialShaderProgram(
          { key: 'layer', ...layer, skinned },
          undefined,
          matPrograms,
          true,
        );
        expect(picked.shaderProgramId).toBe(skinned ? 13 : 11);
      }
    }
    expect(
      resolveMaterialShaderProgram(
        { key: 'custom' },
        { shaderId: 21 as ShaderProgramId, skinned: false },
        matPrograms,
        true,
      ).shaderProgramId,
    ).toBe(21);
    for (const ineligible of [
      { key: 'mask', alphaMode: 'mask' as const },
      { key: 'hash', alphaHash: true },
      { key: 'a2c', alphaToCoverage: true },
      { key: 'clip', clippingPlanes: [[0, 1, 0, 0] as const] },
      { key: 'trans', transparent: true },
      { key: 'preserve', preserveFragmentDiscard: true },
    ]) {
      expect(
        resolveMaterialShaderProgram(ineligible, undefined, matPrograms, true).shaderProgramId,
      ).toBe(10);
    }

    const colorHandle = { id: 1, name: 'color', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depthHandle = {
      id: 2,
      name: 'depth',
      format: 'depth32float',
    } as KernelGraphTextureHandle;

    // 1. Unified depth prepass runs masked shader on queues 2346..2347 & 2450 (rigid) and 2489..2490 (skinned),
    // and position-only on 0..2345 and 2348..2449 (never writing unmasked solid depth over forward-only masked/custom queues).
    const prepassDesc = captureRasterPassEncode((b) =>
      addUnifiedDepthPrepass(
        b as unknown as Parameters<typeof addUnifiedDepthPrepass>[0],
        'standard-scene-surface-data',
        depthHandle,
        true,
      ),
    );
    const prepassDraws = runCapturedEncode(prepassDesc, makeBaseFrame({ skinnedObjectCount: 2 }));
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 0,
        queueMax: 2345,
        overrideShader: 201,
      }),
    );
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 2346,
        queueMax: 2347,
        overrideShader: 203,
      }),
    );
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 2348,
        queueMax: 2449,
        overrideShader: 201,
      }),
    );
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 2450,
        queueMax: 2450,
        overrideShader: 203,
      }),
    );
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 2451,
        queueMax: 2488,
        overrideShader: 204,
      }),
    );
    expect(prepassDraws).toContainEqual(
      expect.objectContaining({
        passTag: PASS_TAG_DEPTH_PREPASS,
        queueMin: 2489,
        queueMax: 2490,
        overrideShader: 205,
      }),
    );

    // 2. EZPMM BasePass splits out queues 2450 & 2490 and overrides them with non-discard `pbrOpaque` / `skinnedPbrOpaque`.
    const opaqueDesc = captureRasterPassEncode((b) =>
      addOpaqueScenePass(
        b as unknown as Parameters<typeof addOpaqueScenePass>[0],
        [colorHandle],
        undefined,
        false,
        depthHandle,
        undefined,
        false,
        false,
        false,
        false,
        false,
        undefined,
        undefined,
        true,
      ),
    );
    const ezpmmDraws = runCapturedEncode(
      opaqueDesc,
      makeBaseFrame({
        seededDepth: true,
        seededMaskedPrepass: true,
        skinnedObjectCount: 2,
      }),
    );
    expect(ezpmmDraws.map((d) => [d.queueMin, d.queueMax, d.overrideShader])).toEqual([
      [0, 2345, undefined],
      [2346, 2346, 101],
      [2347, 2449, undefined],
      [2450, 2450, 101],
      [2451, 2489, undefined],
      [2490, 2490, 102],
      [2491, 2500, undefined],
    ]);
    for (const d of ezpmmDraws) {
      expect(d.drawFlags & DRAW_FLAG_SEEDED_DEPTH).toBe(DRAW_FLAG_SEEDED_DEPTH);
    }

    // 3. Ineligible conditions keep standard masked shader (no non-discard override on 2450/2490).
    for (const ineligibleFrame of [
      makeBaseFrame({ seededDepth: false, seededMaskedPrepass: true, skinnedObjectCount: 2 }),
      makeBaseFrame({ seededDepth: true, seededMaskedPrepass: false, skinnedObjectCount: 2 }),
      makeBaseFrame({
        seededDepth: true,
        seededMaskedPrepass: true,
        hasAlphaToCoverage: true,
        skinnedObjectCount: 2,
      }),
      makeBaseFrame({
        seededDepth: true,
        seededMaskedPrepass: true,
        camera: { cullMask: 0xffff_ffff, clipCaps: true } as KernelStandardPipelineFrame['camera'],
        skinnedObjectCount: 2,
      }),
    ]) {
      const draws = runCapturedEncode(opaqueDesc, ineligibleFrame);
      expect(draws).toHaveLength(1);
      expect(draws[0]).toMatchObject({ queueMin: 0, queueMax: 2500 });
      expect(draws[0]?.overrideShader).toBeUndefined();
    }
  });
});
