import { describe, expect, it } from 'vitest';
import { ThreeDirectKernelHost } from '../direct/direct-renderer-host';
import type { ThreePostProcessing } from '../post-processing';
import { WebGPURenderer } from '../renderer';

interface TestableHost {
  assetCache: { usedViewportDepthThisFrame: boolean; usedViewportColorThisFrame?: boolean };
  fogNodeEnabled: boolean;
  composerAoEnabled: boolean;
  externalFeatures: Map<
    string,
    { name: string; stage?: string; enabled?: boolean; needsOutputDepth?: boolean }
  >;
  standardRenderer?: {
    listFeatures: () => readonly { name: string; stage: string; enabled: boolean }[];
  };
  resolveForwardPrepassOverride: (
    passCtx: { effectiveSampleCount: number; allowPostEffects: boolean },
    finalCamInput: { ao?: { enabled: boolean }; motionBlur?: unknown },
    options: { volumetricFog?: readonly unknown[]; tslPostGraph?: unknown },
  ) => { readonly forwardPrepass?: false };
  resolveDirectOutputOverride: (
    passCtx: {
      isOffscreen: boolean;
      width?: number;
      height?: number;
      canvasFrame?: unknown;
      effectiveSampleCount?: number;
      allowPostEffects: boolean;
    },
    finalCamInput: {
      ao?: { enabled: boolean };
      bloom?: { enabled: boolean };
      fxaa?: boolean;
      motionBlur?: unknown;
      colorLutTextureId?: number;
      hasTransmission?: boolean;
      outputEffects?: Record<string, unknown>;
    },
    options: {
      sampleCount?: 1 | 4;
      clearColorOp?: 'clear' | 'load';
      clearDepthOp?: 'clear' | 'load';
      readbackTicketId?: number;
      tslPostGraph?: unknown;
      ao?: { enabled: boolean };
      bloom?: { enabled: boolean };
      fxaa?: boolean;
      motionBlur?: unknown;
      outputEffects?: Record<string, unknown>;
      volumetricFog?: readonly unknown[];
    },
    sync: { hasTransmission?: boolean },
    renderScale?: number,
  ) => { readonly directOutput?: true; readonly directNeedsPresentBlit?: true };
  headless?: boolean;
  options?: { getSurfaceSize?: () => { readonly width: number; readonly height: number } };
}

function makeHost(): TestableHost {
  const host = new ThreeDirectKernelHost() as unknown as TestableHost;
  host.assetCache = { usedViewportDepthThisFrame: false };
  return host;
}

describe('ThreeDirectKernelHost.resolveForwardPrepassOverride', () => {
  it('omits forward prepass on single-sample Forward even when viewportDepthTexture, tslPost, fogNode, and volumetricFog are active', () => {
    const host = makeHost();
    host.assetCache.usedViewportDepthThisFrame = true;
    host.fogNodeEnabled = true;
    const res = host.resolveForwardPrepassOverride(
      { effectiveSampleCount: 1, allowPostEffects: true },
      {},
      { volumetricFog: [{}], tslPostGraph: {} },
    );
    expect(res).toEqual({ forwardPrepass: false });
  });

  it('keeps forward prepass on 4x MSAA when viewportDepthTexture or post depth consumers are active', () => {
    const host = makeHost();
    host.assetCache.usedViewportDepthThisFrame = true;
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 4, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({});
  });

  it('keeps forward prepass on single-sample Forward when AO, composer AO, motionBlur, or enabled external features are active', () => {
    const host = makeHost();
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        { ao: { enabled: true } },
        {},
      ),
    ).toEqual({});

    host.composerAoEnabled = true;
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({});
    host.composerAoEnabled = false;

    host.externalFeatures.set('custom-fx', {
      name: 'custom-fx',
      stage: 'after-opaque',
      enabled: true,
    });
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({});

    host.externalFeatures.delete('custom-fx');
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({ forwardPrepass: false });
  });

  it('ignores post-tonemap / pre-present overlay external features (e.g. 2D UI & video overlays) when deciding forward prepass', () => {
    const host = makeHost();
    host.externalFeatures.set('native-video-layer', {
      name: 'native-video-layer',
      stage: 'before-present',
      enabled: true,
    });
    host.externalFeatures.set('blitz-ui-overlay', {
      name: 'blitz-ui-overlay',
      stage: 'before-present',
      enabled: true,
    });
    host.externalFeatures.set('hud-after-tonemap', {
      name: 'hud-after-tonemap',
      stage: 'after-tonemap',
      enabled: true,
    });
    host.externalFeatures.set('post-overlay', {
      name: 'post-overlay',
      stage: 'after-post',
      enabled: true,
    });
    host.standardRenderer = {
      listFeatures: () => [
        { name: 'native-video-layer', stage: 'before-present', enabled: true },
        { name: 'blitz-ui-overlay', stage: 'before-present', enabled: true },
        { name: 'hud-after-tonemap', stage: 'after-tonemap', enabled: true },
        { name: 'post-overlay', stage: 'after-post', enabled: true },
      ],
    };

    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({ forwardPrepass: false });

    // An enabled after-depth external feature still keeps forward prepass.
    host.externalFeatures.set('depth-fx', {
      name: 'depth-fx',
      stage: 'after-depth',
      enabled: true,
    });
    host.standardRenderer = {
      listFeatures: () => [
        { name: 'blitz-ui-overlay', stage: 'before-present', enabled: true },
        { name: 'depth-fx', stage: 'after-depth', enabled: true },
      ],
    };
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({});

    // Explicitly requesting output depth on after-tonemap also keeps forward prepass.
    host.externalFeatures.delete('depth-fx');
    host.externalFeatures.set('depth-tonemap-fx', {
      name: 'depth-tonemap-fx',
      stage: 'after-tonemap',
      enabled: true,
      needsOutputDepth: true,
    });
    host.standardRenderer = {
      listFeatures: () => [
        { name: 'blitz-ui-overlay', stage: 'before-present', enabled: true },
        { name: 'depth-tonemap-fx', stage: 'after-tonemap', enabled: true },
      ],
    };
    expect(
      host.resolveForwardPrepassOverride(
        { effectiveSampleCount: 1, allowPostEffects: true },
        {},
        {},
      ),
    ).toEqual({});
  });
});

describe('WebGPURenderer.resolveDirectSampleCount PassNode samples parity', () => {
  it('honors explicit pass(scene, camera, { samples: 0 }) even when renderer has antialias: true (4x)', () => {
    const renderer = new WebGPURenderer({
      antialias: true,
      canvas: { width: 64, height: 64, style: {} } as unknown as HTMLCanvasElement,
    }) as unknown as {
      resolveDirectSampleCount: (post?: ThreePostProcessing) => 1 | 4;
    };
    expect(renderer.resolveDirectSampleCount()).toBe(4);

    const liveOpts: { samples?: number } = { samples: 0 };
    const post = {
      tslPostGraph: {
        primarySampleCount: 1 as const,
        primaryPassOptions: liveOpts,
      },
    } as unknown as ThreePostProcessing;
    expect(renderer.resolveDirectSampleCount(post)).toBe(1);

    // Dynamic toggle on PassNode.options.samples takes effect immediately.
    liveOpts.samples = 4;
    expect(renderer.resolveDirectSampleCount(post)).toBe(4);

    // Omitted PassNode.options.samples falls back to renderer.samples (Three.js PassNode.js:821).
    const inheritPost = {
      tslPostGraph: {
        primaryPassOptions: {},
      },
    } as unknown as ThreePostProcessing;
    expect(renderer.resolveDirectSampleCount(inheritPost)).toBe(4);
  });
});

describe('ThreeDirectKernelHost.resolveDirectOutputOverride (1-Pass Forward LDR)', () => {
  const mainCtx = {
    isOffscreen: false,
    width: 1280,
    height: 720,
    effectiveSampleCount: 1 as const,
    allowPostEffects: true,
  };

  it('enables directOutput on single-sample main swapchain with before-present UI overlay and opaque depth snapshot', () => {
    const host = makeHost();
    host.headless = false;
    host.options = { getSurfaceSize: () => ({ width: 1280, height: 720 }) };
    host.assetCache.usedViewportDepthThisFrame = true;
    host.assetCache.usedViewportColorThisFrame = false;
    host.externalFeatures.set('blitz-ui-overlay', {
      name: 'blitz-ui-overlay',
      stage: 'before-present',
      enabled: true,
    });
    host.standardRenderer = {
      listFeatures: () => [{ name: 'blitz-ui-overlay', stage: 'before-present', enabled: true }],
    };

    expect(
      host.resolveDirectOutputOverride(
        mainCtx,
        { outputEffects: { propagateAlpha: true } },
        {},
        {},
        1.0,
      ),
    ).toEqual({ directOutput: true });

    // Mobile HiDPI: 3D render extent (1188x545) != physical swapchain (2772x1272) -> must request present blit.
    host.options = { getSurfaceSize: () => ({ width: 2772, height: 1272 }) };
    expect(
      host.resolveDirectOutputOverride(
        { ...mainCtx, width: 1188, height: 545 },
        { outputEffects: { propagateAlpha: true } },
        {},
        {},
        1.0,
      ),
    ).toEqual({ directOutput: true, directNeedsPresentBlit: true });
  });

  it('disables directOutput when post, MSAA, offscreen, non-present feature, viewportColor, readback, or loadOp is active', () => {
    const host = makeHost();

    expect(host.resolveDirectOutputOverride({ ...mainCtx, isOffscreen: true }, {}, {}, {})).toEqual(
      {},
    );
    expect(
      host.resolveDirectOutputOverride({ ...mainCtx, effectiveSampleCount: 4 }, {}, {}, {}),
    ).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, {}, { tslPostGraph: {} }, {})).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, {}, { clearColorOp: 'load' }, {})).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, {}, { readbackTicketId: 1 }, {})).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, {}, {}, {}, 0.75)).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, { bloom: { enabled: true } }, {}, {})).toEqual(
      {},
    );
    expect(host.resolveDirectOutputOverride(mainCtx, { fxaa: true }, {}, {})).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, { colorLutTextureId: 7 }, {}, {})).toEqual({});
    expect(host.resolveDirectOutputOverride(mainCtx, {}, {}, { hasTransmission: true })).toEqual(
      {},
    );
    expect(
      host.resolveDirectOutputOverride(
        mainCtx,
        { outputEffects: { vignetteIntensity: 0.3 } },
        {},
        {},
      ),
    ).toEqual({});

    // after-tonemap feature (e.g. SMAA) must stay on HDR->tonemap->after-tonemap graph.
    host.externalFeatures.set('kernel.smaa', {
      name: 'kernel.smaa',
      stage: 'after-tonemap',
      enabled: true,
    });
    expect(host.resolveDirectOutputOverride(mainCtx, {}, {}, {})).toEqual({});
    host.externalFeatures.clear();

    // viewportColorTexture needs opaque color snapshot copy, which cannot safely COPY_SRC swapchain.
    host.assetCache.usedViewportColorThisFrame = true;
    expect(host.resolveDirectOutputOverride(mainCtx, {}, {}, {})).toEqual({});
    host.assetCache.usedViewportColorThisFrame = false;

    host.fogNodeEnabled = true;
    expect(host.resolveDirectOutputOverride(mainCtx, {}, {}, {})).toEqual({});
  });
});
