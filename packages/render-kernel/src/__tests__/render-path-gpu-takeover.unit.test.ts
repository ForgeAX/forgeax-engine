import type { KernelStandardGraphTopology } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import {
  adaptKernelFeatureToRenderPath,
  createCustomFullscreenKernelFeature,
  createDeferredKernelPipeline,
  createDesktopForwardKernelPipeline,
  createFusedNativeUiKernelFeature,
  createMobile1PassForwardKernelPipeline,
  createRenderPathPipeline,
  selectRenderPathKind,
} from '../render-paths/index.js';

function baseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'bgra8unorm',
    hasShadow: false,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    supportsScene4Bgl: true,
    surfaceWidth: 1280,
    surfaceHeight: 720,
    ...overrides,
  };
}

describe('Cutover #2B: Real Composable RenderPath GPU Takeover', () => {
  it('routes topology deterministically across Mobile1PassForward, DesktopForward, and Deferred', () => {
    const mobileTopo = baseTopology({
      hdrFormat: 'rgba8unorm',
      outputFormat: 'rgba8unorm',
      directTargetOutput: true,
      directOutputMergedPass: true,
    });
    const forwardTopo = baseTopology();
    const deferredTopo = baseTopology({ deferredPath: true, compactGbuffer: true });

    expect(selectRenderPathKind(mobileTopo)).toBe('mobile-1pass-forward');
    expect(selectRenderPathKind(forwardTopo)).toBe('desktop-forward');
    expect(selectRenderPathKind(deferredTopo)).toBe('deferred');

    expect(createRenderPathPipeline(mobileTopo).name).toBe(
      'forgeax::render-path-mobile-1pass-forward',
    );
    expect(createRenderPathPipeline(forwardTopo).name).toBe('forgeax::render-path-desktop-forward');
    expect(createRenderPathPipeline(deferredTopo).name).toBe('forgeax::render-path-deferred');
  });

  it('Mobile1PassForward preserves #6008 1-Pass LDR + Vello TBDR fusion + static shadow 0-pass steady state', () => {
    const fusedUi = createFusedNativeUiKernelFeature({ resolveUiTexture: () => 7 as never });

    // Steady-state cached static shadow (`skipShadowRender: true`) + dynamic scale transient + fused Vello UI
    const res = compileKernelRenderPipeline(
      createMobile1PassForwardKernelPipeline(
        baseTopology({
          hdrFormat: 'rgba8unorm',
          outputFormat: 'rgba8unorm',
          directTargetOutput: true,
          directOutputMergedPass: true,
          directNeedsPresentBlit: true,
          hasShadow: true,
          skipShadowRender: true,
          csmArrayLayers: 1,
        }),
      ),
      [fusedUi],
      { surfaceSize: { width: 1280, height: 592 } },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const gpuPasses = res.value
      .inspect()
      .passes.filter((p) => p.kind !== 'readback')
      .map((p) => p.name);
    const texNames = res.value.inspect().resources.map((r) => r.name);

    // 0 shadow raster pass in steady state, 0 present-copy pass with fused Vello UI, 0 HDR rgba16float RT, 0 GBuffer
    expect(gpuPasses).toEqual(['standard-forward-direct', 'vello-native-ui-fused']);
    expect(gpuPasses).not.toContain('standard-present-copy');
    expect(texNames).not.toContain('standard-hdr-color');
    expect(texNames).not.toContain('gbuffer-a');
  });

  it('enforces disabled RenderPathFeature / CustomFullscreenKernelFeature = 0 Passes, 0 Resources', () => {
    const disabledPost = createCustomFullscreenKernelFeature({
      id: 'custom-post-disabled',
      enabled: false,
    });
    const enabledPost = createCustomFullscreenKernelFeature({
      id: 'custom-post-active',
      enabled: true,
    });

    const withoutActive = compileKernelRenderPipeline(
      createDesktopForwardKernelPipeline(baseTopology()),
      [disabledPost],
      { surfaceSize: { width: 640, height: 360 } },
    );
    expect(withoutActive.ok).toBe(true);
    if (!withoutActive.ok) return;
    expect(withoutActive.value.inspect().passes.map((p) => p.name)).not.toContain(
      'custom-post-disabled',
    );
    expect(withoutActive.value.inspect().resources.map((r) => r.name)).not.toContain(
      'custom-post-disabled-out',
    );

    const adaptedDisabled = adaptKernelFeatureToRenderPath(disabledPost);
    const adaptedEnabled = adaptKernelFeatureToRenderPath(enabledPost);
    expect(adaptedDisabled.isEnabled?.({} as never)).toBe(false);
    expect(adaptedEnabled.isEnabled?.({} as never)).toBe(true);

    const withActive = compileKernelRenderPipeline(
      createDesktopForwardKernelPipeline(baseTopology()),
      [disabledPost, enabledPost],
      { surfaceSize: { width: 640, height: 360 } },
    );
    expect(withActive.ok).toBe(true);
    if (!withActive.ok) return;
    expect(withActive.value.inspect().passes.map((p) => p.name)).toContain('custom-post-active');
    expect(withActive.value.inspect().passes.map((p) => p.name)).not.toContain(
      'custom-post-disabled',
    );
  });

  it('Deferred RenderPath pipeline allocates G-Buffer MRTs cleanly and rejects 4x MSAA', () => {
    const slots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(slots, [deferredPipelinePlugin]);
    const rejected = compileKernelRenderPipeline(
      createDeferredKernelPipeline(baseTopology({ deferredPath: true, sampleCount: 4 }), { slots }),
      [],
      { surfaceSize: { width: 800, height: 600 } },
    );
    expect(rejected.ok).toBe(false);

    const okDeferred = compileKernelRenderPipeline(
      createDeferredKernelPipeline(baseTopology({ deferredPath: true, compactGbuffer: true }), {
        slots,
      }),
      [],
      { surfaceSize: { width: 800, height: 600 } },
    );
    expect(okDeferred.ok).toBe(true);
    if (!okDeferred.ok) return;
    const passNames = okDeferred.value.inspect().passes.map((p) => p.name);
    expect(passNames).toContain('standard-gbuffer');
    expect(passNames).toContain('standard-deferred-lighting');
  });
});
