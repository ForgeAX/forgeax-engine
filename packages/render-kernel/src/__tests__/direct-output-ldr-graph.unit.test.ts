import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { ChangedShadowBoundsTracker } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { TextureId } from '../handles.js';
import {
  createKernelStandardPipeline,
  type KernelStandardGraphTopology,
} from '../pipeline/standard-graph.js';
import {
  StandardRendererPasses,
  type StandardRendererPassHost,
} from '../pipeline/standard-renderer-passes.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';

function makeUiOverlayFeature(): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name: 'blitz-ui-overlay',
    stage: 'before-present',
    enabled: true,
    install(builder, targets) {
      return builder.addRasterPass('ui-overlay-before-present', {
        colorAttachments: [
          {
            target: targets.currentColor,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
        encode() {},
      });
    },
  };
}

function makeDirectLdrTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'bgra8unorm',
    bloomFormat: 'rgba16float',
    supportsScene4Bgl: true,
    supportsCompute: true,
    directTargetOutput: true,
    directOutputMergedPass: true,
    outputColorFormats: ['bgra8unorm'],
    forwardPrepass: false,
    prepassMode: 'none',
    sampleCount: 1,
    hasTransparent: true,
    hasSkybox: false,
    aoEnabled: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasShadows: true,
    hasTypedShadowArrays: true,
    csmArrayLayers: 3,
    ...overrides,
  };
}

describe('1-Pass Forward LDR direct-to-swapchain graph', () => {
  it('compiles 1-pass standard-forward-direct + before-present UI overlay with zero HDR RT, zero prepass, and zero grade pass', () => {
    const res = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeDirectLdrTopology()),
      [makeUiOverlayFeature()],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const info = res.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    const texNames = info.resources.map((t) => t.name);

    expect(passNames).toContain('standard-forward-direct');
    expect(passNames).toContain('ui-overlay-before-present');
    expect(passNames).not.toContain('standard-scene-surface-data');
    expect(passNames).not.toContain('standard-grade');
    expect(passNames).not.toContain('standard-tonemap');
    expect(passNames).not.toContain('standard-present-copy');
    expect(texNames).not.toContain('standard-hdr-color');
    expect(texNames).toContain('standard-swapchain');
  });

  it('uses transient rgba8unorm LDR RT + standard-present-copy on Android Vulkan when 3D extent differs from swapchain size and omits stencil ops on depth32float', () => {
    const res = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeDirectLdrTopology({
          outputFormat: 'rgba8unorm',
          outputColorFormats: ['rgba8unorm'],
          supportsDepth32FloatStencil8: false,
          hasStencil: false,
          directNeedsPresentBlit: true,
        }),
      ),
      [makeUiOverlayFeature()],
      { surfaceSize: { width: 1188, height: 545 } },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const info = res.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    const directPass = info.passes.find((p) => p.name === 'standard-forward-direct');
    const blitPass = info.passes.find((p) => p.name === 'standard-present-copy');
    const uiPass = info.passes.find((p) => p.name === 'ui-overlay-before-present');
    const directColorRes = info.resources.find((r) => r.name === 'standard-direct-scene-color');
    const depthRes = info.resources.find((r) => r.name === 'standard-scene-depth');

    expect(directPass).toBeDefined();
    expect(blitPass).toBeDefined();
    expect(uiPass).toBeDefined();
    expect(passNames).not.toContain('standard-scene-surface-data');
    expect(passNames).not.toContain('standard-grade');
    expect(passNames).not.toContain('standard-tonemap');
    expect(info.resources.map((r) => r.name)).not.toContain('standard-hdr-color');

    // Direct pass writes matched-dimension rgba8unorm transient LDR RT + depth32float (no stencil ops).
    expect(directColorRes?.format).toBe('rgba8unorm');
    expect(depthRes?.format).toBe('depth32float');
    expect(directPass?.colorAttachments?.[0]?.target).toBe('standard-direct-scene-color');
    expect(directPass?.depthAttachment?.target).toBe('standard-scene-depth');
    expect(directPass?.depthAttachment?.stencilLoadOp).toBeUndefined();
    expect(directPass?.depthAttachment?.stencilStoreOp).toBeUndefined();

    // Present blit upscales into physical swapchain without depth attachment, then UI overlays on swapchain.
    expect(blitPass?.colorAttachments?.[0]?.target).toBe('standard-swapchain');
    expect(blitPass?.depthAttachment).toBeUndefined();
    expect(uiPass?.colorAttachments?.[0]?.target).toBe('standard-swapchain');
  });

  it('supports hasOpaqueDepthSnapshot direct-to-swapchain (opaque -> depth-snapshot -> transparent -> UI) with zero HDR RT and zero grade pass', () => {
    const res = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeDirectLdrTopology({
          directOutputMergedPass: false,
          hasOpaqueDepthSnapshot: true,
          hasTransparent: true,
        }),
      ),
      [makeUiOverlayFeature()],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const info = res.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    const texNames = info.resources.map((t) => t.name);

    expect(passNames).toContain('standard-forward-opaque');
    expect(passNames).toContain('standard-opaque-depth-snapshot');
    expect(passNames).toContain('standard-forward-transparent');
    expect(passNames).toContain('ui-overlay-before-present');
    expect(passNames).not.toContain('standard-scene-surface-data');
    expect(passNames).not.toContain('standard-grade');
    expect(passNames).not.toContain('standard-tonemap');
    expect(texNames).not.toContain('standard-hdr-color');
    expect(texNames).toContain('standard-swapchain');
  });

  it('preserves persistent CSM shadow pool across offscreen lights=[] passes and mesh mutations under skipShadowRender', () => {
    let nextTexId = 100;
    const destroyedTextures: number[] = [];
    const boundShadowCalls: Array<readonly [number, number, number]> = [];
    const mockHost = {
      assets: {
        createTexture: () => {
          nextTexId += 1;
          return ok(nextTexId as TextureId);
        },
        destroyTexture: (id: number) => {
          destroyedTextures.push(id);
        },
        setSceneShadowArrays: (csm: number, spot: number, point: number) => {
          boundShadowCalls.push([csm, spot, point]);
        },
      },
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      supportsScene4Bgl: true,
      supportsCompute: false,
      supportsStorageTexture: false,
      supportsCubeArrayDepth: false,
      rg16floatRenderable: false,
      shadowMapSize: 1024,
      internalShadowCastersRevision: 1,
      capturePendingVirtualShadowBounds: () => {},
      staticShadowBudgetBytes: 0,
      objects: {
        staticShadowCasters: 0,
        dynamicShadowCasters: 0,
        staticShadowChanges: new ChangedShadowBoundsTracker(),
        dynamicShadowChanges: new ChangedShadowBoundsTracker(),
      },
    } as unknown as StandardRendererPassHost;

    const mockSlots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(mockSlots, [csmShadowPlugin]);
    const passes = new StandardRendererPasses({ ...mockHost, slots: mockSlots });
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const mainCamera = {
      position: [0, 2, 5] as readonly [number, number, number],
      viewProj: identity,
    };
    const sunLights = [
      {
        id: 1,
        kind: 'directional' as const,
        position: [20, 40, 20] as readonly [number, number, number],
        direction: [-0.5, -0.8, -0.3] as readonly [number, number, number],
        color: [1, 1, 1] as readonly [number, number, number],
        intensity: 3.0,
        castShadow: true,
        shadowMapSize: 1024,
        shadowViewProj: identity,
      },
    ];

    const resolveShadow = (
      passes as unknown as {
        resolveShadowFrameSetup: (
          input: Record<string, unknown>,
          hasSkinned?: boolean,
        ) => {
          ok: boolean;
          value: {
            hasShadowLight: boolean;
            renderShadowPass: boolean;
            csmShadowTextureId: TextureId | undefined;
          };
        };
      }
    ).resolveShadowFrameSetup.bind(passes);

    // 1. Initial main-scene frame bakes persistent CSM shadow map.
    const f1 = resolveShadow(
      { camera: mainCamera, lights: sunLights, skipShadowRender: false },
      false,
    );
    expect(f1.ok).toBe(true);
    if (!f1.ok) return;
    expect(f1.value.renderShadowPass).toBe(true);
    const csmTexId = f1.value.csmShadowTextureId;
    expect(csmTexId).toBe(101);

    // 2. Interleaved offscreen RenderTarget pass with lights: [] must NOT destroy CSM texture.
    const offscreen = resolveShadow(
      { camera: mainCamera, lights: [], outputTextureId: 999 as TextureId },
      false,
    );
    expect(offscreen.ok).toBe(true);
    if (!offscreen.ok) return;
    expect(offscreen.value.hasShadowLight).toBe(false);
    expect(offscreen.value.renderShadowPass).toBe(false);
    expect(destroyedTextures).toEqual([]);

    // 3. Dynamic mesh mutation marks content dirty without clearing shadowAtlasRenderedOnce,
    //    so steady-state skipShadowRender=true keeps the baked shadow map (0 Shadow Passes).
    passes.markShadowContentDirty();
    const f2 = resolveShadow(
      { camera: mainCamera, lights: sunLights, skipShadowRender: true },
      false,
    );
    expect(f2.ok).toBe(true);
    if (!f2.ok) return;
    expect(f2.value.renderShadowPass).toBe(false);
    expect(f2.value.csmShadowTextureId).toBe(csmTexId);
    expect(destroyedTextures).toEqual([]);

    // 4. Explicit needsUpdate=true (skipShadowRender=false) immediately rebakes in-place.
    const f3 = resolveShadow(
      { camera: mainCamera, lights: sunLights, skipShadowRender: false },
      false,
    );
    expect(f3.ok).toBe(true);
    if (!f3.ok) return;
    expect(f3.value.renderShadowPass).toBe(true);
    expect(f3.value.csmShadowTextureId).toBe(csmTexId);
    expect(boundShadowCalls).toEqual([[101, 0, 0]]);
  });
});

describe('graded scene output with a fixed scene-size cap', () => {
  const compile = (
    overrides: Partial<KernelStandardGraphTopology>,
    temporal?: 'kernel.taa' | 'kernel.temporalUpscaler',
  ) => {
    const topology = makeDirectLdrTopology({
      directTargetOutput: false,
      directOutputMergedPass: false,
      outputContract: 'standard-output-v2',
      fixedSceneScale: true,
      surfaceWidth: 2460,
      surfaceHeight: 1080,
      renderScale: 0.5,
      ...overrides,
    });
    const features = [makeUiOverlayFeature()];
    if (temporal)
      features.push({
        name: temporal,
        stage: 'before-post',
        enabled: true,
        install: () => ok(undefined),
      });
    return compileKernelRenderPipeline(createKernelStandardPipeline(topology), features, {
      surfaceSize: { width: 2460, height: 1080 },
    })
      .unwrap()
      .inspect();
  };

  it.each([false, true])('finishes at display size before UI with FXAA = %s', (fxaaEnabled) => {
    const info = compile({ fxaaEnabled });
    const target = (name: string) =>
      info.passes.find((p) => p.name === name)?.colorAttachments?.[0]?.target;
    expect(target('standard-grade')).toBe('standard-grade-output');
    expect(info.resources.find((t) => t.name === 'standard-grade-output')?.format).toBe(
      'rgba8unorm',
    );
    expect(target('standard-scene-fxaa')).toBe(
      fxaaEnabled ? 'standard-scene-fxaa-output' : undefined,
    );
    expect(target('standard-final')).toBe('standard-swapchain');
    expect(target('ui-overlay-before-present')).toBe('standard-swapchain');
    const names = info.passes.map((p) => p.name);
    expect(names.indexOf('standard-final')).toBeLessThan(
      names.indexOf('ui-overlay-before-present'),
    );
  });

  it('leaves full resolution and temporally reconstructed grading on the display', () => {
    for (const info of [
      compile({ renderScale: 1 }),
      compile({ fixedSceneScale: false }),
      compile({}, 'kernel.taa'),
      compile({}, 'kernel.temporalUpscaler'),
    ]) {
      expect(
        info.passes.find((p) => p.name === 'standard-grade')?.colorAttachments?.[0]?.target,
      ).toBe('standard-swapchain');
      expect(info.passes.map((p) => p.name)).not.toContain('standard-final');
    }
  });
});

describe('Deferred forward-opaque SSAO uniform flag', () => {
  const probeHasSsaoMask = (
    features: readonly { readonly name: string; readonly enabled?: boolean }[],
    input: Record<string, unknown>,
  ) => {
    const passes = new StandardRendererPasses({
      features,
      historyPool: { invalidate() {} },
    } as unknown as StandardRendererPassHost);
    const internal = passes as unknown as {
      prepareForwardInlineSsrState: (
        i: Record<string, unknown>,
        w: number,
        h: number,
        fmt: GPUTextureFormat,
        direct: boolean,
      ) => void;
      buildViewSsrTail: (i: Record<string, unknown>) => { readonly hasSsaoMask: boolean };
    };
    internal.prepareForwardInlineSsrState(input, 1280, 720, 'rgba16float', false);
    return internal.buildViewSsrTail(input).hasSsaoMask;
  };

  it('sets hasSsaoMask (ssr_proj_meta.w) when Deferred AO is active and clears it when DynamicGi or SSGI suppresses AO', () => {
    expect(probeHasSsaoMask([], { deferredPath: true, deferredAo: { enabled: true } })).toBe(true);
    expect(probeHasSsaoMask([], { deferredPath: true, deferredAo: { enabled: false } })).toBe(
      false,
    );
    expect(
      probeHasSsaoMask([{ name: 'kernel.dynamic-gi', enabled: true }], {
        deferredPath: true,
        deferredAo: { enabled: true },
      }),
    ).toBe(false);
    expect(
      probeHasSsaoMask([{ name: 'kernel.ssgi', enabled: true }], {
        deferredPath: true,
        deferredAo: { enabled: true },
      }),
    ).toBe(false);
    expect(
      probeHasSsaoMask([{ name: 'kernel.dynamic-gi', enabled: false }], {
        deferredPath: true,
        deferredAo: { enabled: true },
      }),
    ).toBe(true);
  });
});
