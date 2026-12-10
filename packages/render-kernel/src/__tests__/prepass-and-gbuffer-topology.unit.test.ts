import { describe, expect, it } from 'vitest';
import { CMD_DRAW_FULLSCREEN, FrameRecorder } from '../command-stream.js';
import type { KernelOwnedAssetApi } from '../contract.js';
import { textureFormatBytesPerPixel } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphTextureHandle,
  KernelRenderFeature,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import type { KernelStandardGraphTopology } from '../pipeline/standard-graph-passes.js';
import { buildStandardTopologyKey } from '../pipeline/standard-renderer-helpers.js';
import type { KernelStandardFrameInput, KernelStandardPipelineFrame } from '../pipeline/types.js';

const GPU_TEX_COPY_SRC = 0x01;
const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createMockAssets(): KernelOwnedAssetApi {
  let nextId = 1;
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'createTexture') return () => ok(nextId++ as TextureId);
        if (prop === 'registerShaderProgram') return () => ok(nextId++ as ShaderProgramId);
        if (prop === 'createSampler') return () => ok(nextId++ as SamplerId);
        if (prop === 'createBuffer') return () => ok(nextId++ as BufferId);
        return () => ok(undefined);
      },
    },
  ) as unknown as KernelOwnedAssetApi;
}

function makeBaseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    surfaceWidth: 256,
    surfaceHeight: 144,
    ...overrides,
  };
}

function makeKeyBase(overrides: Partial<Parameters<typeof buildStandardTopologyKey>[1]> = {}) {
  return {
    hdrFormat: 'rgba16float' as GPUTextureFormat,
    outputFormat: 'rgba8unorm' as GPUTextureFormat,
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    shadowAtlasHeight: 0,
    primaryShadowTileDim: 0,
    hasTransparent: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    directTargetOutput: false,
    outputColorFormats: ['rgba8unorm' as GPUTextureFormat],
    hasExternalOutputTarget: false,
    hasExternalDepthTarget: false,
    hasBackgroundTexture: false,
    hasStencil: false,
    supportsDepth32FloatStencil8: true,
    hasTransmission: false,
    hasContactShadow: false,
    hasOpaqueDepthSnapshot: false,
    hasOpaqueColorSnapshot: false,
    ...overrides,
  };
}

function makeFrameInput(
  overrides: Partial<Omit<KernelStandardFrameInput, 'objects'>> = {},
): Omit<KernelStandardFrameInput, 'objects'> {
  return {
    width: 256,
    height: 144,
    camera: {
      view: IDENT_MAT4,
      proj: IDENT_MAT4,
      viewProj: IDENT_MAT4,
      position: [0, 1, 5] as const,
      ...overrides.camera,
    },
    lights: [],
    ...overrides,
  };
}

function makeDecalStubFeature(
  onSeenDepth?: (depth: KernelGraphTextureHandle | undefined) => void,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name: 'kernel.projected-decals',
    stage: 'after-opaque',
    install(builder, targets) {
      const depth = targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      onSeenDepth?.(depth);
      const src = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture('decal-stub-out', { format: src.format });
      if (!outRes.ok) return outRes;
      const pRes = builder.addRasterPass('decal-apply', {
        reads: depth !== undefined ? [src, depth] : [src],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        encode() {},
      });
      if (!pRes.ok) return pRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };
}

function sumPassColorBytesPerPixel(info: CompiledKernelGraphInfo, passName: string): number {
  const pass = info.passes.find((p) => p.name === passName);
  expect(pass).toBeDefined();
  let total = 0;
  for (const att of pass?.colorAttachments ?? []) {
    const res = info.resources.find((r) => r.name === att.target);
    expect(res).toBeDefined();
    if (res !== undefined) {
      total += textureFormatBytesPerPixel(res.format);
    }
  }
  return total;
}

describe('Unified 4-state Forward Prepass & 24 B/px Compact Deferred GBuffer topology (C-P0-4..8)', () => {
  it('Mode 0 (none / forwardPrepass: false): omits prepass & depth consumers across 1x/4x/FXAA while keeping main depth clear', () => {
    for (const cfg of [
      { sampleCount: 1 as const, fxaa: false },
      { sampleCount: 1 as const, fxaa: true },
      { sampleCount: 4 as const, fxaa: false },
      { sampleCount: 4 as const, fxaa: true },
    ]) {
      const { topology } = buildStandardTopologyKey(
        makeFrameInput({
          forwardPrepass: false,
          forwardInlineSsr: { enabled: true },
          forwardFullDepthSsao: { enabled: true },
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5],
            sampleCount: cfg.sampleCount,
            fxaa: cfg.fxaa,
            ao: { enabled: true },
            motionBlur: { shutterAngle: 180, maxRadiusPixels: 16 },
          },
        }),
        makeKeyBase({
          hasContactShadow: true,
          forwardScreenShadow: { format: 'r8unorm', neutral: false },
        }),
        [],
      );

      expect(topology.prepassMode).toBe('none');
      expect(topology.forwardPrepass).toBe(false);
      expect(topology.needsMsaaDepthResolve).toBe(false);
      expect(topology.aoEnabled).toBe(false);
      expect(topology.forwardFullDepthSsao).toBe(false);
      expect(topology.forwardInlineSsr).toBe(false);
      expect(topology.hasContactShadow).toBe(false);
      expect(topology.forwardScreenShadow).toBeUndefined();
      expect(topology.fxaaEnabled).toBe(cfg.fxaa);
      if (cfg.sampleCount === 4) {
        expect(topology.hasMotionBlur).toBe(false);
      }

      const compiled = compileKernelRenderPipeline(createKernelStandardPipeline(topology), [], {
        surfaceSize: { width: 256, height: 144 },
      }).unwrap();
      const info = compiled.inspect();
      const passNames = info.passes.map((p) => p.name);

      expect(passNames).not.toContain('standard-scene-surface-data');
      expect(passNames).not.toContain('standard-depth-prepass');
      expect(passNames).not.toContain('standard-scene-surface-center');
      expect(passNames).not.toContain('standard-forward-depth-prepass');
      expect(passNames).not.toContain('forward-screen-depth-resolve');
      expect(passNames).not.toContain('hzb-seed');
      expect(passNames).not.toContain('ssao-calc');
      expect(passNames).not.toContain('standard-contact-mask');
      if (cfg.sampleCount === 4) {
        expect(passNames).not.toContain('standard-motion-blur');
      }
      expect(passNames.includes('standard-final')).toBe(cfg.fxaa);

      const mainPass = info.passes.find((p) => p.name === 'standard-forward-opaque');
      expect(mainPass?.depthAttachment).toMatchObject({
        target: 'standard-scene-depth',
        loadOp: 'clear',
      });
      expect(info.resources.find((r) => r.name === 'standard-scene-depth')?.sampleCount).toBe(
        cfg.sampleCount,
      );
    }
  });

  it('Mode 1 (single-sample): emits colorless prepass or split static-depth + moving-velocity without clearing depth twice', () => {
    // 1a. Plain 1x Forward: colorless `standard-scene-surface-data` primes `standard-scene-depth`; main loads it.
    const plain = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ sampleCount: 1 })),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const plainInfo = plain.inspect();
    const plainPre = plainInfo.passes.find((p) => p.name === 'standard-scene-surface-data');
    const plainMain = plainInfo.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(plainPre?.colorAttachments).toEqual([]);
    expect(plainPre?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
      storeOp: 'store',
    });
    expect(plainMain?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'load',
    });

    // 1b. Split 1x velocity prepass: `standard-depth-prepass` (colorless) + `standard-depth-velocity` (r32uint, loadOp:'load')
    //     -> `standard-forward-opaque` (loadOp:'load'), zero duplicate `standard-scene-surface-data`.
    const vel = createSceneVelocityKernelFeature(createMockAssets()).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    try {
      const { topology } = buildStandardTopologyKey(makeFrameInput(), makeKeyBase(), [vel.feature]);
      expect(topology.prepassMode).toBe('single-sample');
      expect(topology.hasVelocityFeature).toBe(true);
      const splitInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline(topology),
        [vel.feature],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const splitNames = splitInfo.passes.map((p) => p.name);
      expect(splitNames).toContain('standard-depth-prepass');
      expect(splitNames).toContain('standard-depth-velocity');
      expect(splitNames).not.toContain('standard-scene-surface-data');
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-depth-prepass')?.colorAttachments,
      ).toEqual([]);
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-depth-velocity')?.depthAttachment?.loadOp,
      ).toBe('load');
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment?.loadOp,
      ).toBe('load');
      expect(splitInfo.resources.find((r) => r.name === 'standard-scene-velocity')?.format).toBe(
        'r32uint',
      );
    } finally {
      vel.dispose();
    }
  });

  it('Mode 2 (msaa-native): supports pre-opaque colorless & motion-matched depth resolve, hzbSeedMsaa resolve-skip, and single merged sky+opaque+transparent auto-discard batch', () => {
    // 2a. Pre-opaque colorless `forward-screen-depth-resolve` + merged `sky + opaque + transparent` with auto-discard.
    const { topology: contactTopo } = buildStandardTopologyKey(
      makeFrameInput({
        skybox: { zenith: [0.1, 0.2, 0.5], horizon: [0.5, 0.6, 0.8], ground: [0.2, 0.2, 0.2] },
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({ hasTransparent: true, hasContactShadow: true }),
      [],
    );
    expect(contactTopo.prepassMode).toBe('msaa-native');
    expect(contactTopo.needsMsaaDepthResolve).toBe(true);
    expect(contactTopo.msaaTemporal).toBe(false);

    const contactInfo = compileKernelRenderPipeline(createKernelStandardPipeline(contactTopo), [], {
      surfaceSize: { width: 256, height: 144 },
    })
      .unwrap()
      .inspect();
    const contactNames = contactInfo.passes.map((p) => p.name);
    expect(contactNames.indexOf('standard-scene-surface-data')).toBeLessThan(
      contactNames.indexOf('forward-screen-depth-resolve'),
    );
    expect(contactNames.indexOf('forward-screen-depth-resolve')).toBeLessThan(
      contactNames.indexOf('standard-contact-mask'),
    );
    expect(contactNames.indexOf('standard-contact-mask')).toBeLessThan(
      contactNames.indexOf('standard-skybox'),
    );
    expect(contactNames).not.toContain('standard-scene-surface-center');
    expect(contactNames).not.toContain('standard-msaa-color-sync');

    // Colorless resolve: 0 color attachments, outputs 1x depth32float.
    const colorlessResolve = contactInfo.passes.find(
      (p) => p.name === 'forward-screen-depth-resolve',
    );
    expect(colorlessResolve?.colorAttachments).toEqual([]);
    expect(colorlessResolve?.depthAttachment?.target).toBe('forward-screen-depth-resolve-depth');

    // Single merged MSAA color pass (`sky + opaque + transparent`) with 1 resolve + auto-discard.
    const mergedBatch = contactInfo.rasterBatches.find(
      (b) => b.name === 'standard-skybox + standard-forward-opaque + standard-forward-transparent',
    );
    expect(mergedBatch).toBeDefined();
    expect(mergedBatch?.colorAttachments[0]).toMatchObject({
      target: 'standard-hdr-msaa',
      resolveTarget: 'standard-hdr-color',
      loadOp: 'clear',
      storeOp: 'discard',
    });

    // 2b. Motion-matched MSAA depth+temporal co-resolve (`msaaTemporal: true`): 1 rgba16float color attachment (no r32float aux).
    const vel = createSceneVelocityKernelFeature(createMockAssets()).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    try {
      const { topology: motionTopo } = buildStandardTopologyKey(
        makeFrameInput({
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5],
            sampleCount: 4,
            motionBlur: { shutterAngle: 180, maxRadiusPixels: 16 },
          },
        }),
        makeKeyBase(),
        [vel.feature],
      );
      expect(motionTopo.prepassMode).toBe('msaa-native');
      expect(motionTopo.msaaTemporal).toBe(true);
      expect(motionTopo.needsMsaaDepthResolve).toBe(true);

      const motionInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline(motionTopo),
        [vel.feature],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const velPass = motionInfo.passes.find((p) => p.name === 'standard-depth-velocity');
      expect(velPass?.colorAttachments?.map((c) => c.target)).toEqual(['scene-temporal-msaa']);
      expect(motionInfo.resources.find((r) => r.name === 'scene-temporal-msaa')).toMatchObject({
        format: 'rgba16float',
        sampleCount: 4,
      });
      const pairedResolve = motionInfo.passes.find(
        (p) => p.name === 'forward-screen-depth-resolve',
      );
      expect(pairedResolve?.colorAttachments?.map((c) => c.target)).toEqual([
        'standard-scene-temporal',
      ]);
      expect(motionInfo.resources.find((r) => r.name === 'standard-scene-temporal')).toMatchObject({
        format: 'rgba16float',
        sampleCount: 1,
      });
      expect(pairedResolve?.depthAttachment?.target).toBe('forward-screen-depth-resolve-depth');
      expect(motionInfo.passes.map((p) => p.name)).not.toContain('standard-scene-surface-data');
    } finally {
      vel.dispose();
    }

    // 2c. Inline SSR without 1x depth consumers on compute-capable WebGPU skips `forward-screen-depth-resolve`
    //     and feeds 4x `standard-scene-depth` directly into `hzb-seed` (`hzbSeedMsaa`).
    const { topology: ssrSkipTopo } = buildStandardTopologyKey(
      makeFrameInput({
        forwardInlineSsr: { enabled: true },
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({ supportsCompute: true }),
      [],
    );
    expect(ssrSkipTopo.prepassMode).toBe('msaa-native');
    expect(ssrSkipTopo.needsMsaaDepthResolve).toBe(false);

    const ssrSkipCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(ssrSkipTopo),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const ssrSkipInfo = ssrSkipCompiled.inspect();
    expect(ssrSkipInfo.passes.map((p) => p.name)).not.toContain('forward-screen-depth-resolve');
    expect(ssrSkipInfo.passes.map((p) => p.name)).toContain('hzb-seed');
    expect(
      ssrSkipInfo.dependencies.some(
        (d) =>
          d.kind === 'RAW' &&
          d.resource === 'standard-scene-depth' &&
          d.fromPass === 'standard-scene-surface-data' &&
          d.toPass === 'hzb-seed',
      ),
    ).toBe(true);

    // Confirm `hzb-seed` binds `hzbSeedMsaa` shader when skipping depth resolve.
    const rec = new FrameRecorder();
    ssrSkipCompiled.record(rec, {
      width: 256,
      height: 144,
      compositeOnly: false,
      supportsScene4Bgl: true,
      skipScene4BglDraw: true,
      camera: { viewProj: IDENT_MAT4, position: [0, 1, 5] },
      clearColor: [0, 0, 0, 1],
      clearColorOp: 'clear',
      clearDepthOp: 'clear',
      customOpaqueDraws: [],
      customTransparentDraws: [],
      customShadowQueues: [],
      fallbackDraws: [],
      ssrHistoryReadId: 10,
      ssrHistoryWriteId: 11,
      tonemapUboBytes: new Uint8Array(64),
      postSampler: 1,
      colorLutTextureId: 0,
      shaders: {
        hzbSeed: 700 as ShaderProgramId,
        hzbSeedMsaa: 777 as ShaderProgramId,
        hzbReduce: 701 as ShaderProgramId,
        ssrHistoryCopy: 702 as ShaderProgramId,
        tonemapOutput: 703 as ShaderProgramId,
        tonemapLdr: 704 as ShaderProgramId,
      },
    } as unknown as KernelStandardPipelineFrame);
    const fullscreenShaders: number[] = [];
    const words = rec.commandSlice;
    for (let cursor = 0; cursor < words.length; ) {
      const hdr = words[cursor] as number;
      const op = hdr & 0xffff;
      const len = hdr >>> 16;
      if (op === CMD_DRAW_FULLSCREEN) {
        fullscreenShaders.push(words[cursor + 1] as number);
      }
      cursor += len;
    }
    expect(fullscreenShaders).toContain(777);
    expect(fullscreenShaders).not.toContain(700);
  });

  it('Mode 3 (msaa-center-only / WebGL2): keeps 4x MSAA on main targets and emits 1x colorless standard-scene-surface-center for early depth consumers', () => {
    let seenDecalDepth: KernelGraphTextureHandle | undefined;
    const decalStub = makeDecalStubFeature((d) => {
      seenDecalDepth = d;
    });

    const { topology } = buildStandardTopologyKey(
      makeFrameInput({
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({
        supportsScene4Bgl: false,
        supportsCompute: false,
        hasContactShadow: true,
      }),
      [decalStub],
    );

    // WebGL2 4x MSAA MUST NOT be silently downgraded to 1x!
    expect(topology.sampleCount).toBe(4);
    expect(topology.prepassMode).toBe('msaa-center-only');
    expect(topology.needsMsaaDepthResolve).toBe(false);

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(topology),
      [decalStub],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const info = compiled.inspect();
    const passNames = info.passes.map((p) => p.name);

    expect(passNames).toContain('standard-scene-surface-center');
    expect(passNames).not.toContain('standard-scene-surface-data');
    expect(passNames).not.toContain('forward-screen-depth-resolve');

    const centerPass = info.passes.find((p) => p.name === 'standard-scene-surface-center');
    expect(centerPass?.colorAttachments).toEqual([]);
    expect(centerPass?.depthAttachment).toMatchObject({
      target: 'standard-scene-surface-depth',
      loadOp: 'clear',
      storeOp: 'store',
    });

    // Main targets remain 4x MSAA and main opaque pass clears 4x depth directly.
    expect(info.resources.find((r) => r.name === 'standard-hdr-msaa')?.sampleCount).toBe(4);
    expect(info.resources.find((r) => r.name === 'standard-scene-depth')?.sampleCount).toBe(4);
    expect(info.resources.find((r) => r.name === 'standard-scene-surface-depth')).toMatchObject({
      format: 'depth32float',
      sampleCount: 1,
    });
    expect(
      info.passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment,
    ).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
    });
    expect(seenDecalDepth?.name).toBe('standard-scene-surface-depth');
  });

  it('enforces 0 B/px normal/roughness in Forward Prepass and no COPY_SRC on sampled-only scene-depth', () => {
    const scenarios: readonly {
      readonly label: string;
      readonly topology: KernelStandardGraphTopology;
      readonly features?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
    }[] = [
      {
        label: 'forward-contact-shadow',
        topology: makeBaseTopology({ hasContactShadow: true }),
      },
      {
        label: 'forward-full-depth-ssao',
        topology: makeBaseTopology({ forwardFullDepthSsao: true }),
      },
      {
        label: 'forward-inline-ssr',
        topology: makeBaseTopology({ forwardInlineSsr: true, hzbMipCount: 4 }),
      },
      {
        label: 'forward-decals-1x',
        topology: makeBaseTopology(),
        features: [makeDecalStubFeature()],
      },
      {
        label: 'forward-decals-4x',
        topology: makeBaseTopology({ sampleCount: 4 }),
        features: [makeDecalStubFeature()],
      },
    ];

    for (const s of scenarios) {
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(s.topology),
        s.features ?? [],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const resNames = info.resources.map((r) => r.name);
      const passNames = info.passes.map((p) => p.name);
      expect(resNames, s.label).not.toContain('standard-scene-surface-normal');
      expect(resNames, s.label).not.toContain('standard-gbuf-normal');
      expect(passNames, s.label).not.toContain('standard-gbuffer');

      const prepass = info.passes.find(
        (p) => p.name === 'standard-scene-surface-data' || p.name === 'standard-depth-prepass',
      );
      expect(prepass, s.label).toBeDefined();
      expect(prepass?.colorAttachments, s.label).toEqual([]);

      const depthRes = info.resources.find((r) => r.name === 'standard-scene-depth');
      expect(depthRes, s.label).toBeDefined();
      expect((depthRes?.derivedUsage ?? 0) & GPU_TEX_COPY_SRC, s.label).toBe(0);
    }
  });

  it('enforces 24 B/px Compact Deferred standard-gbuffer/4 (even with SSS/foliage) and 28 B/px with compactGbufferChannels', () => {
    // 1. Default Compact Deferred: 5 MRTs = rgba16float (8) + 4x r32uint (16) = 24 B/px.
    const compactDefault = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
        }),
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const compactPass = compactDefault.passes.find((p) => p.name === 'standard-gbuffer');
    expect(compactPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
    ]);
    expect(
      compactPass?.colorAttachments?.map(
        (c) => compactDefault.resources.find((r) => r.name === c.target)?.format,
      ),
    ).toEqual(['rgba16float', 'r32uint', 'r32uint', 'r32uint', 'r32uint']);
    expect(sumPassColorBytesPerPixel(compactDefault, 'standard-gbuffer')).toBe(24);

    // 2. Compact Deferred WITH SSS / foliage (`deferredSubsurface: true`): GBuffer stays 24 B/px (5 MRTs)!
    const compactSss = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
          deferredSubsurface: true,
        }),
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const compactSssPass = compactSss.passes.find((p) => p.name === 'standard-gbuffer');
    expect(compactSssPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
    ]);
    expect(sumPassColorBytesPerPixel(compactSss, 'standard-gbuffer')).toBe(24);
    expect(
      compactSss.passes
        .find((p) => p.name === 'standard-deferred-lighting')
        ?.colorAttachments?.map((c) => c.target),
    ).toContain('standard-subsurface-diffuse');

    // 3. Compact Deferred with optional `compactGbufferChannels: true`: +4 B/px r32uint = 28 B/px (NOT 36 B/px!).
    const compactChannels = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
          compactGbufferChannels: true,
        }),
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const channelsPass = compactChannels.passes.find((p) => p.name === 'standard-gbuffer');
    expect(channelsPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
      'deferred-lighting-channels',
    ]);
    expect(
      compactChannels.resources.find((r) => r.name === 'deferred-lighting-channels')?.format,
    ).toBe('r32uint');
    expect(sumPassColorBytesPerPixel(compactChannels, 'standard-gbuffer')).toBe(28);

    // 4. Full Deferred (`compactGbuffer: false`) comparison: 36 B/px (40 B/px with SSS).
    const fullDef = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: false,
        }),
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    expect(fullDef.resources.find((r) => r.name === 'standard-gbuffer-normal-packed')?.format).toBe(
      'rg32uint',
    );
    expect(sumPassColorBytesPerPixel(fullDef, 'standard-gbuffer')).toBe(36);
  });
});
