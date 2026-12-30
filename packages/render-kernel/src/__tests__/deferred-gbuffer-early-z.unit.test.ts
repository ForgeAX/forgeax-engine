import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  addDeferredGBufferPass,
  hasDeferredOpaqueDiscardRisk,
} from '@forgeax/engine-shader/feature-deferred';
import type {
  ClusterLodPreparedInstanceDraw,
  DirectRowIndirectDrawOptions,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  buildKernelDeferredGbufferVisibleSurfaceWgsl,
  buildKernelDeferredGbufferWgsl,
  WGSL_KERNEL_DEFERRED_GBUFFER,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_OPAQUE,
  WGSL_KERNEL_DEFERRED_GBUFFER_OPAQUE,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { DRAW_FLAG_INSTANCING, DRAW_FLAG_SEEDED_DEPTH } from '../command-stream.js';
import { ok } from '../errors.js';
import type { KernelGraphRasterPassDesc, KernelGraphTextureHandle } from '../graph/types.js';
import type { BindingSetId, BufferId, MaterialId, MeshId, ShaderProgramId } from '../handles.js';
import {
  PASS_TAG_GBUFFER,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_SEEDED_EQUAL,
} from '../pso-key.js';

interface RecordedDrawRenderers {
  readonly passTag: number;
  readonly drawFlags: number;
  readonly queueMin: number;
  readonly queueMax: number;
  readonly overrideShader?: ShaderProgramId | undefined;
}

interface RecordedPipelineCall {
  readonly shaderId: ShaderProgramId;
  readonly stateBits: number;
}

function captureDeferredPass(
  registerPass: (builder: {
    addRasterPass: (
      name: string,
      desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>,
    ) => ReturnType<typeof ok<void>>;
    addComputePass: () => ReturnType<typeof ok<void>>;
    addReadbackPass: () => ReturnType<typeof ok<void>>;
    view: (h: KernelGraphTextureHandle) => KernelGraphTextureHandle;
  }) => unknown,
  targetName = 'standard-gbuffer',
): KernelGraphRasterPassDesc<KernelStandardPipelineFrame> {
  let captured: KernelGraphRasterPassDesc<KernelStandardPipelineFrame> | undefined;
  registerPass({
    addRasterPass(name, desc) {
      if (name === targetName) captured = desc;
      return ok(undefined);
    },
    addComputePass() {
      return ok(undefined);
    },
    addReadbackPass() {
      return ok(undefined);
    },
    view(h) {
      return h;
    },
  });
  if (captured === undefined) throw new Error(`Expected raster pass "${targetName}"`);
  return captured;
}

function runDeferredPass(
  desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>,
  frame: KernelStandardPipelineFrame,
): {
  readonly draws: RecordedDrawRenderers[];
  readonly pipelines: RecordedPipelineCall[];
} {
  const draws: RecordedDrawRenderers[] = [];
  const pipelines: RecordedPipelineCall[] = [];
  const mockRes = {
    beginBindingSet() {
      return {
        bindBuffer() {},
        finish: () => 77 as BindingSetId,
      };
    },
  };
  desc.prepare?.(frame, mockRes as unknown as Parameters<NonNullable<typeof desc.prepare>>[1]);
  const mockPass = {
    setViewport() {},
    setScissor() {},
    setStencilReference() {},
    setShaderPipeline(shaderId: ShaderProgramId, stateBits: number) {
      pipelines.push({ shaderId, stateBits });
    },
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
  return { draws, pipelines };
}

const RIGID_DISCARD_SHADER = 501 as ShaderProgramId;
const RIGID_OPAQUE_SHADER = 502 as ShaderProgramId;
const SKINNED_DISCARD_SHADER = 511 as ShaderProgramId;
const SKINNED_OPAQUE_SHADER = 512 as ShaderProgramId;
const VS_DISCARD_SHADER = 521 as ShaderProgramId;
const VS_OPAQUE_SHADER = 522 as ShaderProgramId;
const CUSTOM_QUEUE_SHADER = 599 as ShaderProgramId;

function makeDeferredFrame(
  overrides: Partial<KernelStandardPipelineFrame> = {},
): KernelStandardPipelineFrame {
  return {
    supportsScene4Bgl: true,
    skipScene4BglDraw: false,
    width: 128,
    height: 128,
    camera: { cullMask: 0xffff_ffff, viewProj: new Float32Array(16) },
    mainCullId: 1,
    viewUniformOffset: 0,
    viewUniformLength: 256,
    skinnedObjectCount: 0,
    hasTexturedMaterial: true,
    hasMaterialClipping: false,
    hasAlphaHash: false,
    hasAlphaToCoverage: false,
    hasLodFade: false,
    customDeferredGbufferQueues: [],
    customShadowQueues: [],
    occlusionCandidates: false,
    occlusionIndirect: undefined,
    getDeferredGbufferOpaqueShader: (
      _compact,
      _withTemporal,
      _useCompactChannels,
      _hasSubsurfaceContext,
      skinned,
    ) => (skinned ? SKINNED_OPAQUE_SHADER : RIGID_OPAQUE_SHADER),
    shaders: {
      deferredGbuffer: RIGID_DISCARD_SHADER,
      deferredGbufferUntextured: RIGID_DISCARD_SHADER,
      deferredGbufferSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferUntexturedSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferCompact: RIGID_DISCARD_SHADER,
      deferredGbufferCompactUntextured: RIGID_DISCARD_SHADER,
      deferredGbufferCompactSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferCompactUntexturedSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferTemporal: RIGID_DISCARD_SHADER,
      deferredGbufferTemporalUntextured: RIGID_DISCARD_SHADER,
      deferredGbufferTemporalSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferTemporalUntexturedSkinned: SKINNED_DISCARD_SHADER,
      deferredGbufferVisibleSurface: VS_DISCARD_SHADER,
      deferredGbufferVisibleSurfaceUntextured: VS_DISCARD_SHADER,
      deferredGbufferVisibleSurfaceSkinned: VS_DISCARD_SHADER,
      deferredGbufferVisibleSurfaceUntexturedSkinned: VS_DISCARD_SHADER,
      deferredGbufferVisibleSurfaceOpaque: VS_OPAQUE_SHADER,
      deferredGbufferVisibleSurfaceUntexturedOpaque: VS_OPAQUE_SHADER,
      deferredGbufferVisibleSurfaceSkinnedOpaque: VS_OPAQUE_SHADER,
      deferredGbufferVisibleSurfaceUntexturedSkinnedOpaque: VS_OPAQUE_SHADER,
    },
    ...overrides,
  } as unknown as KernelStandardPipelineFrame;
}

describe('Deferred GBuffer Hardware Early-Z (DRAW_FLAG_SEEDED_DEPTH & noDiscard)', () => {
  it('emits zero discard statements in all noDiscard Deferred GBuffer & visible-surface WGSL permutations and passes Rust naga', async () => {
    const wasm = await ensureReady();
    const failures: string[] = [];
    const validate = (label: string, code: string, expectedEntry: string) => {
      expect(code, label).not.toContain('__FX_');
      expect(code, label).toContain(`fn ${expectedEntry}(`);
      expect(/\bdiscard\b/.test(code), `${label} must not contain discard`).toBe(false);
      try {
        const parsed = wasm.parse(code);
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (err) {
        failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    // Baseline discard-bearing shaders retain discard for masked/clipped/alphaHash/LOD-fade draws.
    expect(/\bdiscard\b/.test(WGSL_KERNEL_DEFERRED_GBUFFER)).toBe(true);
    expect(/\bdiscard\b/.test(WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT)).toBe(true);

    // Prebuilt no-discard exports keep canonical Deferred GBuffer entry points.
    validate(
      'WGSL_KERNEL_DEFERRED_GBUFFER_OPAQUE',
      WGSL_KERNEL_DEFERRED_GBUFFER_OPAQUE,
      'fs_gbuffer',
    );
    validate(
      'WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_OPAQUE',
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_OPAQUE,
      'fs_gbuffer_compact',
    );

    // Full permutation matrix of buildKernelDeferredGbufferWgsl({ noDiscard: true }).
    for (const compact of [false, true]) {
      for (const withTemporal of [false, true]) {
        for (const skinned of [false, true]) {
          for (const untextured of [false, true]) {
            const compactChannelsOpts = compact ? [false, true] : [false];
            for (const compactChannels of compactChannelsOpts) {
              const label = `gbuf/${compact ? 'compact' : 'full'}/${withTemporal ? 'temp' : 'notemp'}/${skinned ? 'skin' : 'rigid'}/${untextured ? 'untex' : 'tex'}/${compactChannels ? 'ch' : 'noch'}`;
              const code = buildKernelDeferredGbufferWgsl({
                compact,
                withTemporal,
                skinned,
                untextured,
                compactChannels,
                noDiscard: true,
              });
              validate(label, code, compact ? 'fs_gbuffer_compact' : 'fs_gbuffer');
            }
          }
        }
      }
    }

    // Visible-surface no-discard variants (usePrimitiveIndex = false for portable naga check).
    for (const skinned of [false, true]) {
      for (const untextured of [false, true]) {
        const code = buildKernelDeferredGbufferVisibleSurfaceWgsl(skinned, untextured, false, true);
        validate(
          `vis-surface/${skinned ? 'skin' : 'rigid'}/${untextured ? 'untex' : 'tex'}`,
          code,
          skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer',
        );
      }
    }

    expect(failures).toEqual([]);
  });

  it('emits DRAW_FLAG_SEEDED_DEPTH and noDiscard shader strictly on prepass-covered opaque queues and never on masked, custom, or tail queues', () => {
    const tex = { id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depth = { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle;
    const dgbuf = { normalPacked: tex, specular: tex, albedo: tex };

    const passDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );
    const frame = makeDeferredFrame({
      skinnedObjectCount: 2,
      unfoggedOpaque: true,
      customDeferredGbufferQueues: [{ queue: 2360, shaderId: CUSTOM_QUEUE_SHADER }],
    });
    const { draws } = runDeferredPass(passDesc, frame);
    const findCovering = (queue: number) =>
      draws.find(
        (d) => d.passTag === PASS_TAG_GBUFFER && d.queueMin <= queue && queue <= d.queueMax,
      );

    // Prepass-covered pure opaque rigid queues: seeded + noDiscard rigid opaque shader.
    for (const q of [2000, 2342, 2345, 2349]) {
      const draw = findCovering(q);
      expect(draw, `rigid opaque queue ${q}`).toBeDefined();
      expect((draw?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH, `seeded q=${q}`).toBe(
        DRAW_FLAG_SEEDED_DEPTH,
      );
      expect(draw?.overrideShader, `shader q=${q}`).toBe(RIGID_OPAQUE_SHADER);
    }

    // Prepass-covered pure opaque skinned queues: seeded + noDiscard skinned opaque shader.
    for (const q of [2460, 2466, 2475, 2487]) {
      const draw = findCovering(q);
      expect(draw, `skinned opaque queue ${q}`).toBeDefined();
      expect((draw?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH, `seeded q=${q}`).toBe(
        DRAW_FLAG_SEEDED_DEPTH,
      );
      expect(draw?.overrideShader, `shader q=${q}`).toBe(SKINNED_OPAQUE_SHADER);
    }

    // Masked queues (skipped by scene-velocity prepass): MUST keep depthWrite=true and discard shader.
    for (const [q, expectedShader] of [
      [2344, RIGID_DISCARD_SHADER],
      [2450, RIGID_DISCARD_SHADER],
      [2468, SKINNED_DISCARD_SHADER],
      [2490, SKINNED_DISCARD_SHADER],
      [2360, CUSTOM_QUEUE_SHADER],
    ] as const) {
      const draw = findCovering(q);
      expect(draw, `masked/custom queue ${q}`).toBeDefined();
      expect((draw?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH, `unseeded q=${q}`).toBe(0);
      expect(draw?.overrideShader, `discard shader q=${q}`).toBe(expectedShader);
    }

    // skipForwardOnlyQueue = false: forward-only & tail ranges (2346..2348, 2350..2450, 2488..2490, 2491..2500) stay unseeded + discard.
    const fullRangeDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        false,
        true,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );
    const fullDraws = runDeferredPass(
      fullRangeDesc,
      makeDeferredFrame({ skinnedObjectCount: 1 }),
    ).draws;
    const findFull = (q: number) => fullDraws.find((d) => d.queueMin <= q && q <= d.queueMax);
    for (const q of [2000, 2345, 2349]) {
      expect((findFull(q)?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH, `full seeded ${q}`).toBe(
        DRAW_FLAG_SEEDED_DEPTH,
      );
      expect(findFull(q)?.overrideShader).toBe(RIGID_OPAQUE_SHADER);
    }
    for (const q of [2346, 2348, 2350, 2450, 2488, 2490, 2495]) {
      expect((findFull(q)?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH, `full unseeded ${q}`).toBe(0);
    }
  });

  it('propagates seededDepth identically to direct-row indirect and Cluster-LOD draws while shielding masked/custom draws', () => {
    const tex = { id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depth = { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle;
    const dgbuf = { normalPacked: tex, specular: tex, albedo: tex };
    const indirectCalls: DirectRowIndirectDrawOptions[] = [];

    const passDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );

    const opaqueBits =
      RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK;
    const maskedBits = opaqueBits | RENDER_STATE_SEEDED_EQUAL;
    const makeClusterDraw = (
      baseQueue: number,
      renderStateBits: number,
    ): ClusterLodPreparedInstanceDraw =>
      ({
        objectId: baseQueue,
        sceneRow: 0,
        meshId: 1 as MeshId,
        materialId: 1 as MaterialId,
        shaderProgramId: RIGID_DISCARD_SHADER,
        renderStateBits,
        vertexLayoutId: 0,
        baseQueue,
        selectedIndexBuffer: 10 as BufferId,
        fallbackIndexBuffer: 11 as BufferId,
        drawPairBuffer: 12 as BufferId,
        selectedDrawByteOffset: 0,
        fallbackDrawByteOffset: 20,
        rowSliceBuffer: 13 as BufferId,
        rowSliceByteOffset: 0,
        fallbackOnly: false,
        fallbackIndexCount: 3,
      }) as unknown as ClusterLodPreparedInstanceDraw;

    const frame = makeDeferredFrame({
      skinnedObjectCount: 1,
      customDeferredGbufferQueues: [{ queue: 2360, shaderId: CUSTOM_QUEUE_SHADER }],
      encodeDirectRowIndirectDraws: (_pass, opts) => {
        indirectCalls.push(opts);
        return true;
      },
      clusterLodMainPlan: {
        active: true,
        draws: [
          makeClusterDraw(2000, opaqueBits),
          makeClusterDraw(2450, maskedBits),
          makeClusterDraw(2360, opaqueBits),
        ],
      } as unknown as KernelStandardPipelineFrame['clusterLodMainPlan'],
    });

    const { pipelines } = runDeferredPass(passDesc, frame);
    const findIndirect = (q: number) =>
      indirectCalls.find((c) => c.queueMin <= q && q <= c.queueMax);
    expect(findIndirect(2000)?.seededDepth).toBe(true);
    expect(findIndirect(2000)?.overrideShader).toBe(RIGID_OPAQUE_SHADER);
    expect(findIndirect(2460)?.seededDepth).toBe(true);
    expect(findIndirect(2460)?.overrideShader).toBe(SKINNED_OPAQUE_SHADER);
    expect(findIndirect(2450)?.seededDepth).toBeUndefined();
    expect(findIndirect(2450)?.overrideShader).toBe(RIGID_DISCARD_SHADER);
    expect(findIndirect(2490)?.seededDepth).toBeUndefined();
    expect(findIndirect(2490)?.overrideShader).toBe(SKINNED_DISCARD_SHADER);
    expect(findIndirect(2360)?.seededDepth).toBeUndefined();
    expect(findIndirect(2360)?.overrideShader).toBe(CUSTOM_QUEUE_SHADER);

    // Cluster-LOD selected pass pipelines:
    // 1) queue 2000 opaque: noDiscard shader + depthWrite cleared + GreaterEqual preserved.
    expect(pipelines[0]?.shaderId).toBe(RIGID_OPAQUE_SHADER);
    expect((pipelines[0]?.stateBits ?? 0) & RENDER_STATE_DEPTH_WRITE).toBe(0);
    expect((pipelines[0]?.stateBits ?? 0) & RENDER_STATE_DEPTH_GREATER_EQUAL).toBe(
      RENDER_STATE_DEPTH_GREATER_EQUAL,
    );
    // 2) queue 2450 masked: discard shader + depthWrite preserved!
    expect(pipelines[1]?.shaderId).toBe(RIGID_DISCARD_SHADER);
    expect((pipelines[1]?.stateBits ?? 0) & RENDER_STATE_DEPTH_WRITE).toBe(
      RENDER_STATE_DEPTH_WRITE,
    );
    // 3) queue 2360 custom: custom shader + depthWrite preserved!
    expect(pipelines[2]?.shaderId).toBe(CUSTOM_QUEUE_SHADER);
    expect((pipelines[2]?.stateBits ?? 0) & RENDER_STATE_DEPTH_WRITE).toBe(
      RENDER_STATE_DEPTH_WRITE,
    );
  });

  it('keeps depthWrite=true when unseeded, when depthPrepassSeededProbe is false, or when skipTemporal is true', () => {
    const tex = { id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depth = { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle;
    const dgbuf = { normalPacked: tex, specular: tex, albedo: tex };

    // Unseeded primary pass (hasPrepopulatedDepth = false): depthWrite stays ON, noDiscard opaque still active.
    const unseededDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        true,
        false,
        false,
        true,
        false,
      ),
    );
    const unseededDraws = runDeferredPass(
      unseededDesc,
      makeDeferredFrame({ skinnedObjectCount: 1 }),
    ).draws;
    expect(unseededDraws.every((d) => (d.drawFlags & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);
    expect(
      unseededDraws.find((d) => d.queueMin <= 2000 && d.queueMax >= 2000)?.overrideShader,
    ).toBe(RIGID_OPAQUE_SHADER);

    // Unseeded two-phase late pass (`standard-gbuffer-late`) also preserves depthWrite=true!
    const unseededLateDesc = captureDeferredPass(
      (b) =>
        addDeferredGBufferPass(
          b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
          tex,
          depth,
          dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
          false,
          false,
          true,
          true,
          true,
          false,
          false,
          true,
          false,
        ),
      'standard-gbuffer-late',
    );
    const unseededLateDraws = runDeferredPass(
      unseededLateDesc,
      makeDeferredFrame({ skinnedObjectCount: 1 }),
    ).draws;
    expect(unseededLateDraws.every((d) => (d.drawFlags & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);

    // Probe returns false (e.g. velocity feature installed but inactive / 0 draws): depthWrite stays ON.
    const probeFalseDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        () => false,
      ),
    );
    const probeFalseDraws = runDeferredPass(probeFalseDesc, makeDeferredFrame()).draws;
    expect(probeFalseDraws.every((d) => (d.drawFlags & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);

    // camera.skipTemporal = true (scene-velocity prepareDraws returns early): depthWrite stays ON.
    const probeTrueDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        dgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );
    const skipTemporalDraws = runDeferredPass(
      probeTrueDesc,
      makeDeferredFrame({
        camera: {
          cullMask: 0xffff_ffff,
          skipTemporal: true,
        } as KernelStandardPipelineFrame['camera'],
      }),
    ).draws;
    expect(skipTemporalDraws.every((d) => (d.drawFlags & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);
  });

  it('falls back to discard-bearing GBuffer shader and unseeded depthWrite for every single discard trigger', () => {
    const tex = { id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle;
    const depth = { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle;
    const standardDgbuf = { normalPacked: tex, specular: tex, albedo: tex };
    const visSurfaceDgbuf = {
      normalPacked: tex,
      specular: tex,
      albedo: tex,
      visibleSurface: tex,
      temporal: tex,
    };

    const cleanFrame = makeDeferredFrame();
    expect(hasDeferredOpaqueDiscardRisk(cleanFrame)).toBe(false);

    const riskCases: readonly (readonly [string, Partial<KernelStandardPipelineFrame>])[] = [
      [
        'camera.clippingPlane',
        {
          camera: {
            cullMask: 0xffff_ffff,
            clippingPlane: [0, 1, 0, 0],
          } as KernelStandardPipelineFrame['camera'],
        },
      ],
      [
        'camera.clippingPlane1',
        {
          camera: {
            cullMask: 0xffff_ffff,
            clippingPlane1: [1, 0, 0, 0],
          } as KernelStandardPipelineFrame['camera'],
        },
      ],
      [
        'camera.clippingPlanes',
        {
          camera: {
            cullMask: 0xffff_ffff,
            clippingPlanes: [[0, 0, 1, 0]],
          } as KernelStandardPipelineFrame['camera'],
        },
      ],
      [
        'camera.clipCaps',
        {
          camera: {
            cullMask: 0xffff_ffff,
            clipCaps: true,
          } as KernelStandardPipelineFrame['camera'],
        },
      ],
      ['hasMaterialClipping', { hasMaterialClipping: true }],
      ['hasAlphaHash', { hasAlphaHash: true }],
      ['hasAlphaToCoverage', { hasAlphaToCoverage: true }],
      [
        'camera.hasLodTransition',
        {
          camera: {
            cullMask: 0xffff_ffff,
            hasLodTransition: true,
          } as KernelStandardPipelineFrame['camera'],
        },
      ],
      ['hasLodFade', { hasLodFade: true }],
    ];

    const stdDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        standardDgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );
    const vsDesc = captureDeferredPass((b) =>
      addDeferredGBufferPass(
        b as unknown as Parameters<typeof addDeferredGBufferPass>[0],
        tex,
        depth,
        visSurfaceDgbuf as Parameters<typeof addDeferredGBufferPass>[3],
        false,
        false,
        true,
        false,
        false,
        false,
        false,
        true,
        true,
        () => true,
      ),
    );

    // Verify clean visible-surface selects noDiscard visible-surface opaque shader.
    const cleanVsDraw = runDeferredPass(vsDesc, cleanFrame).draws.find(
      (d) => d.queueMin <= 2000 && d.queueMax >= 2000,
    );
    expect(cleanVsDraw?.overrideShader).toBe(VS_OPAQUE_SHADER);
    expect((cleanVsDraw?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH).toBe(DRAW_FLAG_SEEDED_DEPTH);

    for (const [label, override] of riskCases) {
      const f = makeDeferredFrame(override);
      expect(hasDeferredOpaqueDiscardRisk(f), label).toBe(true);
      const stdDraw = runDeferredPass(stdDesc, f).draws.find(
        (d) => d.queueMin <= 2000 && d.queueMax >= 2000,
      );
      expect(stdDraw?.overrideShader, `${label} standard shader`).toBe(RIGID_DISCARD_SHADER);
      expect(stdDraw?.drawFlags, `${label} standard unseeded`).toBe(DRAW_FLAG_INSTANCING);

      const vsDraw = runDeferredPass(vsDesc, f).draws.find(
        (d) => d.queueMin <= 2000 && d.queueMax >= 2000,
      );
      expect(vsDraw?.overrideShader, `${label} vis-surface shader`).toBe(VS_DISCARD_SHADER);
      expect(vsDraw?.drawFlags, `${label} vis-surface unseeded`).toBe(DRAW_FLAG_INSTANCING);
    }
  });
});
