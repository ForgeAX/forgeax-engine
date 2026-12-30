import { describe, expect, it, vi } from 'vitest';
import type { KernelError, ShaderProgramId } from '../kernel-primitives.js';
import { err, ok } from '../kernel-primitives.js';
import {
  passShaderError,
  passShaderReady,
  passShaderUnavailable,
  resolveCachedCustomShader,
  resolveDeferredGbufferPassShader,
  resolveShaderForPass,
} from '../pass-shader-resolution.js';
import { addDeferredGBufferPass } from '../standard-deferred-graph-passes.js';
import { addOpaqueScenePass, addUnifiedDepthPrepass } from '../standard-graph-passes.js';
import {
  buildCustomGBufferQueueEntry,
  buildCustomScreenShadowQueueEntry,
  buildCustomShadowQueueEntry,
  buildLazyDeferredGbufferQueueEntry,
} from '../standard-renderer-custom-queues.js';
import type { CachedCustomShaderRecord } from '../standard-renderer-resources.js';
import { assignCustomCardCaptureQueueEntry } from '../standard-renderer-wave-e.js';
import { addStandardTypedShadowPasses } from '../standard-shadow-array-passes.js';
import type { KernelResourceKey, KernelStandardPipelineFrame } from '../types.js';

const COMPILE_ERR: KernelError = {
  code: 'shader-compile-failed',
  message: 'simulated lazy shader compilation failure',
};

function makePendingRecord(
  code = '/* wgsl */',
  extra?: Partial<CachedCustomShaderRecord>,
): CachedCustomShaderRecord {
  return {
    code,
    skinned: false,
    compiledShaderId: undefined,
    resolutionState: 'pending',
    options: { lazy: true },
    ...extra,
  };
}

describe('explicit pass shader resolution state machine & zero magic getters', () => {
  it('distinguishes not-needed, ready, unavailable, fallback, and error without ever returning 0', () => {
    const resolver = vi.fn((key: KernelResourceKey) => {
      if (key === 'ok-shader') return passShaderReady(42 as ShaderProgramId);
      if (key === 'bad-shader') return passShaderError(COMPILE_ERR);
      return passShaderUnavailable();
    });
    const frame = { resolveShaderForPass: resolver };

    // 1. not-needed: never calls resolver or fallback.
    const fbSpy = vi.fn(() => 99 as ShaderProgramId);
    const notNeeded = resolveShaderForPass(frame, {
      needed: false,
      shaderKey: 'ok-shader',
      fallback: fbSpy,
    });
    expect(notNeeded).toEqual({ status: 'not-needed', shaderId: undefined });
    expect(resolver).not.toHaveBeenCalled();
    expect(fbSpy).not.toHaveBeenCalled();

    // 2. ready: returns compiled id and never touches lazy fallback.
    const ready = resolveShaderForPass(frame, {
      shaderKey: 'ok-shader',
      fallback: fbSpy,
    });
    expect(ready).toEqual({ status: 'ready', shaderId: 42 });
    expect(fbSpy).not.toHaveBeenCalled();

    // 3. error without fallback: returns undefined (NEVER 0) + preserves error.
    const errored = resolveShaderForPass(frame, { shaderKey: 'bad-shader' });
    expect(errored.status).toBe('error');
    expect(errored.shaderId).toBeUndefined();
    expect(errored.error).toBe(COMPILE_ERR);
    // Counterexample to the old `0 ?? fallback` bug: `undefined ?? fallback` now cleanly selects fallback.
    expect(errored.shaderId ?? (77 as ShaderProgramId)).toBe(77);

    // 4. error with fallback: transitions explicitly to 'fallback' with valid id + retains error.
    const fellBack = resolveShaderForPass(frame, {
      shaderKey: 'bad-shader',
      fallback: () => 88 as ShaderProgramId,
    });
    expect(fellBack).toEqual({ status: 'fallback', shaderId: 88, error: COMPILE_ERR });

    // 5. unavailable without fallback: returns undefined (NEVER 0).
    const unavail = resolveShaderForPass(frame, { shaderKey: 'missing-shader' });
    expect(unavail).toEqual({ status: 'unavailable', shaderId: undefined });

    // 6. explicit shaderId: 0 is never accepted as ready.
    const zeroFallback = resolveShaderForPass(
      {},
      { shaderId: 0 as ShaderProgramId, fallback: () => 55 as ShaderProgramId },
    );
    expect(zeroFallback).toEqual({ status: 'fallback', shaderId: 55 });
  });

  it('compiles a cached lazy custom shader once on first use and caches both ready and error states', () => {
    const shaders = new Map<KernelResourceKey, CachedCustomShaderRecord>([
      ['lazy-ok', makePendingRecord('/* ok */')],
      ['lazy-fail', makePendingRecord('/* bad */')],
      ['lazy-4bgl', makePendingRecord('/* 4bgl */')],
    ]);
    let nextId = 100;
    const compile = vi.fn((key: KernelResourceKey) => {
      if (key === 'lazy-fail') return err(COMPILE_ERR);
      nextId += 1;
      return ok(nextId as ShaderProgramId);
    });
    const link = (source: unknown) => ({ code: String(source), passVariant: false });

    const first = resolveCachedCustomShader(shaders, 'lazy-ok', true, link, compile);
    const second = resolveCachedCustomShader(shaders, 'lazy-ok', true, link, compile);
    expect(first).toEqual({ status: 'ready', shaderId: 101 });
    expect(second).toEqual({ status: 'ready', shaderId: 101 });
    expect(compile).toHaveBeenCalledTimes(1);

    // Failed compilation caches error and returns undefined (never 0) without retry churn.
    const fail1 = resolveCachedCustomShader(shaders, 'lazy-fail', true, link, compile);
    const fail2 = resolveCachedCustomShader(shaders, 'lazy-fail', true, link, compile);
    expect(fail1).toEqual({ status: 'error', shaderId: undefined, error: COMPILE_ERR });
    expect(fail2).toEqual({ status: 'error', shaderId: undefined, error: COMPILE_ERR });
    expect(compile).toHaveBeenCalledTimes(2);

    // Path-ineligible 4BGL shader on WebGL2 returns 'unavailable' without compiling.
    const webgl2Unavail = resolveCachedCustomShader(shaders, 'lazy-4bgl', false, link, compile);
    expect(webgl2Unavail).toEqual({ status: 'unavailable', shaderId: undefined });
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it('constructs plain custom queue entries with zero magic getter descriptors', () => {
    const shaders = new Map<KernelResourceKey, CachedCustomShaderRecord>([
      ['shd', makePendingRecord()],
      ['pre', makePendingRecord()],
      ['fss', makePendingRecord()],
      ['fgbuf', makePendingRecord()],
      ['card', makePendingRecord()],
      [
        'dgbuf',
        makePendingRecord('/* dgbuf */', {
          options: {
            lazy: true,
            colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
            temporalVariant: {
              key: 'dgbuf:temporal',
              build: () => {
                throw new Error('temporalVariant.build must not run during descriptor creation');
              },
            },
          },
        }),
      ],
    ]);

    const shadowEntry = buildCustomShadowQueueEntry(
      shaders,
      2491,
      { key: 'shd' },
      { key: 'pre' },
      'fss',
      true,
    );
    const gbufEntry = buildCustomGBufferQueueEntry(shaders, 1000, 'fgbuf', false);
    const fssEntry = buildCustomScreenShadowQueueEntry(shaders, 2350, 'fss', false);
    const cardEntry = assignCustomCardCaptureQueueEntry([], 1001, { key: 'card' }, () => 1001)
      .list[0];
    expect(cardEntry).toBeDefined();
    const dgbufEntry = buildLazyDeferredGbufferQueueEntry(
      shaders,
      1002,
      'dgbuf',
      undefined,
      undefined,
      'fss',
      false,
    );
    expect(dgbufEntry.temporal).toBeDefined();

    // None of these entries may define getter properties.
    const checkTargets: readonly (readonly [object | undefined, string])[] = [
      [shadowEntry, 'shaderId'],
      [shadowEntry, 'depthPrepassShaderId'],
      [shadowEntry, 'screenShadowShaderId'],
      [gbufEntry, 'shaderId'],
      [fssEntry, 'screenShadowShaderId'],
      [cardEntry, 'shaderId'],
      [dgbufEntry, 'shaderId'],
      [dgbufEntry, 'fullSssShaderId'],
      [dgbufEntry, 'compactShaderId'],
      [dgbufEntry, 'screenShadowShaderId'],
      [dgbufEntry.temporal, 'shaderId'],
      [dgbufEntry.temporal, 'fullSssShaderId'],
    ];
    for (const [obj, prop] of checkTargets) {
      expect(obj).toBeDefined();
      const desc = Object.getOwnPropertyDescriptor(obj as object, prop);
      expect(desc?.get, `${String(prop)} must not be a magic getter`).toBeUndefined();
    }
    expect(shadowEntry.shaderKey).toBe('shd');
    expect(shadowEntry.shaderId).toBeUndefined();
    expect(shadowEntry.depthPrepassShaderKey).toBe('pre');
    expect(dgbufEntry.shaderKey).toBe('dgbuf');
    expect(dgbufEntry.fullSssShaderKey).toBe('dgbuf:full-sss');
    expect(dgbufEntry.temporal?.shaderKey).toBe('dgbuf:temporal');
  });

  it('falls back cleanly across deferred GBuffer compact/temporal failures instead of returning 0', () => {
    const resolved = resolveDeferredGbufferPassShader(
      {
        resolveShaderForPass: (key) => {
          if (key === 'dgbuf:compact:temporal') return passShaderError(COMPILE_ERR);
          if (key === 'dgbuf:temporal') return passShaderReady(310 as ShaderProgramId);
          return passShaderUnavailable();
        },
      },
      {
        queue: 1002,
        shaderKey: 'dgbuf',
        compactShaderKey: 'dgbuf:compact',
        temporal: {
          shaderKey: 'dgbuf:temporal',
          compactShaderKey: 'dgbuf:compact:temporal',
        },
      },
      { compact: true, withTemporal: true, hasSubsurfaceContext: false },
    );
    expect(resolved).toEqual({ status: 'fallback', shaderId: 310, error: COMPILE_ERR });
  });
});

describe('premature eager shader trigger counterexamples in graph passes', () => {
  it('does not compile lazy prepass or WebGL2 fallback prepass shaders when unused on WebGPU 4BGL', () => {
    const resolvedKeys: KernelResourceKey[] = [];
    const fallbackPrepassRead = vi.fn(() => 999 as ShaderProgramId);
    const skinnedPrepassRead = vi.fn(() => 888 as ShaderProgramId);
    const depthPrepassMasked = 12 as ShaderProgramId;
    const depthPositionOnly = 10 as ShaderProgramId;
    const depthPrepass = 11 as ShaderProgramId;

    const shaders = {
      pbrOpaque: 15 as ShaderProgramId,
      depthPositionOnly,
      depthPrepass,
      depthPrepassMasked,
      get fallbackDepthPrepassInstanced() {
        return fallbackPrepassRead();
      },
      get depthPrepassSkinned() {
        return skinnedPrepassRead();
      },
      get depthPrepassMaskedSkinned() {
        return skinnedPrepassRead();
      },
      get skinnedPbrOpaque() {
        return skinnedPrepassRead();
      },
    };

    const makeFrame = (
      customShadowQueues: KernelStandardPipelineFrame['customShadowQueues'],
      resolver: KernelStandardPipelineFrame['resolveShaderForPass'],
    ) =>
      ({
        supportsScene4Bgl: true,
        skipScene4BglDraw: false,
        compositeOnly: false,
        width: 256,
        height: 256,
        camera: { cullMask: 0xffff_ffff, viewProj: new Float32Array(16) },
        overrideShaderId: 0,
        forwardScreenRoute: 'none',
        seededDepth: true,
        seededMaskedPrepass: true,
        hasMaterialClipping: false,
        hasAlphaToCoverage: false,
        occlusionCandidates: false,
        geometryLane: 'direct',
        mainCullId: 1,
        viewUniformOffset: 0,
        viewUniformLength: 64,
        shadowBindSet: 0,
        skinnedObjectCount: 0,
        customOpaqueDraws: [],
        customTransparentDraws: [],
        customShadowQueues,
        customDeferredGbufferQueues: [],
        customGBufferQueues: [],
        resolveShaderForPass: resolver,
        shaders,
      }) as unknown as KernelStandardPipelineFrame;

    // 1. Forward opaque pass inspects customShadowQueues masked/prepass metadata WITHOUT compiling prepass.
    let opaqueEncode: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
    const opaqueBuilder = {
      addRasterPass: (
        _name: string,
        desc: { encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void },
      ) => {
        opaqueEncode = desc.encode;
        return ok(undefined);
      },
    };
    const tex = { id: 1, name: 't', format: 'rgba16float' };
    const depthTex = { id: 2, name: 'd', format: 'depth32float' };
    addOpaqueScenePass(
      opaqueBuilder as never,
      [tex as never],
      undefined,
      false,
      depthTex as never,
      undefined,
      false,
      false,
      false,
      false,
      false,
      undefined,
      undefined,
      true,
    );
    const noopPass = {
      setViewport: () => {},
      setScissorRect: () => {},
      drawRenderers: () => {},
    };
    opaqueEncode?.(
      noopPass,
      makeFrame(
        [
          {
            queue: 2365,
            shaderKey: 'unused-shd',
            depthPrepassShaderKey: 'unused-pre',
            masked: true,
          },
        ],
        (key) => {
          resolvedKeys.push(key);
          return passShaderReady(50 as ShaderProgramId);
        },
      ),
    );
    expect(resolvedKeys).toEqual([]);
    expect(skinnedPrepassRead).not.toHaveBeenCalled();

    // 2. Unified depth prepass on WebGPU 4BGL:
    //    - prepare() never touches WebGL2 fallbackDepthPrepassInstanced
    //    - encode() skips skinned custom prepass when skinnedObjectCount === 0
    //    - failed rigid custom prepass falls back cleanly to depthPrepassMasked (NEVER 0)
    let prePrepare: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
    let preEncode: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
    const preBuilder = {
      addRasterPass: (
        _name: string,
        desc: {
          prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
          encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void;
        },
      ) => {
        prePrepare = desc.prepare;
        preEncode = desc.encode;
        return ok(undefined);
      },
    };
    addUnifiedDepthPrepass(preBuilder as never, 'standard-scene-surface-data', depthTex as never);
    const preDraws: { queueMin: number; queueMax: number; overrideShader?: number }[] = [];
    const preFrame = makeFrame(
      [
        {
          queue: 2365,
          shaderKey: 'rigid-shd',
          depthPrepassShaderKey: 'bad-rigid-pre',
          masked: true,
        },
        {
          queue: 2472,
          shaderKey: 'skin-shd',
          depthPrepassShaderKey: 'unused-skin-pre',
          skinned: true,
        },
      ],
      (key) => {
        resolvedKeys.push(key);
        if (key === 'bad-rigid-pre') return passShaderError(COMPILE_ERR);
        return passShaderReady(77 as ShaderProgramId);
      },
    );
    prePrepare?.(preFrame, {});
    preEncode?.(
      {
        setViewport: () => {},
        setScissorRect: () => {},
        drawRenderers: (d: { queueMin: number; queueMax: number; overrideShader?: number }) => {
          preDraws.push(d);
        },
      },
      preFrame,
    );

    expect(fallbackPrepassRead).not.toHaveBeenCalled();
    expect(skinnedPrepassRead).not.toHaveBeenCalled();
    expect(resolvedKeys).toEqual(['bad-rigid-pre']);
    const fallbackDraw = preDraws.find((d) => d.queueMin === 2365 && d.queueMax === 2365);
    expect(fallbackDraw?.overrideShader).toBe(depthPrepassMasked);
  });

  it('skips unused skinned/opaque shadow shaders and falls back cleanly on failed custom shadow shader', () => {
    const resolvedKeys: KernelResourceKey[] = [];
    const shadowRead = vi.fn(() => 201 as ShaderProgramId);
    const skinnedShadowRead = vi.fn(() => 205 as ShaderProgramId);
    const shadowMasked = 202 as ShaderProgramId;

    const passes: Record<
      string,
      {
        prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
        encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void;
      }
    > = {};
    const builder = {
      view: (tex: unknown) => tex,
      addRasterPass: (name: string, desc: (typeof passes)[string]) => {
        passes[name] = desc;
        return ok(undefined);
      },
    };
    const shadowTex = { id: 3, name: 'csm', format: 'depth32float' };
    addStandardTypedShadowPasses(builder as never, { csmArrayLayers: 1 } as never, {
      csmShadowDepth: shadowTex as never,
    });

    const draws: { queueMin: number; queueMax: number; overrideShader?: number }[] = [];
    const frame = {
      supportsScene4Bgl: true,
      skipScene4BglDraw: false,
      hasShadowLight: true,
      renderShadowPass: true,
      hasShadowClipping: true,
      dirCascadeCount: 1,
      cascadeCount: 1,
      csmDirtyLayerMask: 1,
      cascadeViewUboBytes: [new Uint8Array(64)],
      cascadeVps: [new Float32Array(16)],
      shadowCullIds: [1],
      skinnedObjectCount: 0,
      camera: {},
      customShadowQueues: [
        { queue: 2491, shaderKey: 'failing-rigid-shadow', masked: true },
        { queue: 2471, shaderKey: 'unused-skinned-shadow', skinned: true },
      ],
      resolveShaderForPass: (key: KernelResourceKey) => {
        resolvedKeys.push(key);
        if (key === 'failing-rigid-shadow') return passShaderError(COMPILE_ERR);
        return passShaderReady(333 as ShaderProgramId);
      },
      shaders: {
        get shadow() {
          return shadowRead();
        },
        shadowMasked,
        get skinnedShadow() {
          return skinnedShadowRead();
        },
        get skinnedShadowOpaque() {
          return skinnedShadowRead();
        },
      },
    } as unknown as KernelStandardPipelineFrame;

    const csmPass = passes['standard-shadow-csm-0'];
    expect(csmPass).toBeDefined();
    csmPass?.prepare?.(frame, { writeUniform: () => ({ offset: 0, length: 64 }) });
    csmPass?.encode?.(
      {
        drawRenderers: (d: { queueMin: number; queueMax: number; overrideShader?: number }) => {
          draws.push(d);
        },
      },
      frame,
    );

    // hasShadowClipping: true must not compile unmasked `shadow`; skinnedObjectCount === 0 must not
    // compile built-in or custom skinned shadow shaders.
    expect(shadowRead).not.toHaveBeenCalled();
    expect(skinnedShadowRead).not.toHaveBeenCalled();
    expect(resolvedKeys).toEqual(['failing-rigid-shadow']);
    const customDraw = draws.find((d) => d.queueMin === 2491 && d.queueMax === 2491);
    expect(customDraw?.overrideShader).toBe(shadowMasked);
  });

  it('does not compile deferredGbufferSkinned when skinnedObjectCount === 0', () => {
    const skinnedDeferredRead = vi.fn(() => 602 as ShaderProgramId);
    let encodeFn: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
    const builder = {
      addRasterPass: (
        _name: string,
        desc: { encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void },
      ) => {
        encodeFn = desc.encode;
        return ok(undefined);
      },
    };
    const tex = { id: 1, name: 't', format: 'rgba16float' };
    const depth = { id: 2, name: 'd', format: 'depth32float' };
    addDeferredGBufferPass(
      builder as never,
      tex as never,
      depth as never,
      { normalPacked: tex, specular: tex, albedo: tex } as never,
      false,
      false,
      false,
    );
    const frame = {
      supportsScene4Bgl: true,
      skipScene4BglDraw: false,
      width: 128,
      height: 128,
      camera: { cullMask: 0xffff_ffff },
      mainCullId: 1,
      viewUniformOffset: 0,
      viewUniformLength: 64,
      skinnedObjectCount: 0,
      hasTexturedMaterial: true,
      customDeferredGbufferQueues: [],
      customShadowQueues: [],
      shaders: {
        deferredGbuffer: 601 as ShaderProgramId,
        get deferredGbufferSkinned() {
          return skinnedDeferredRead();
        },
      },
    } as unknown as KernelStandardPipelineFrame;

    encodeFn?.({ setViewport: () => {}, setScissorRect: () => {}, drawRenderers: () => {} }, frame);
    expect(skinnedDeferredRead).not.toHaveBeenCalled();
  });
});
