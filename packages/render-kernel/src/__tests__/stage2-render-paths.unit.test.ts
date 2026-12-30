import { describe, expect, it } from 'vitest';
import {
  createCustomFullscreenFeature,
  createDeferredPipeline,
  createDesktopForwardPipeline,
  createMobile1PassForwardPipeline,
  createOptInFeature,
  RENDER_PATH_ORDER,
  type RenderPathPassRecord,
} from '../index.js';

function collectPasses(
  pipeline: ReturnType<typeof createMobile1PassForwardPipeline>,
  pipelineKind: 'mobile-1pass-forward' | 'desktop-forward' | 'deferred',
  shadowAtlas?: number,
): RenderPathPassRecord[] {
  const passes: RenderPathPassRecord[] = [];
  pipeline.recordFrame({
    pipelineKind,
    width: 1280,
    height: 720,
    frameIndex: 1,
    elapsedSeconds: 0.016,
    resources: shadowAtlas !== undefined ? { shadowAtlas } : {},
    graph: {
      addPass(p) {
        passes.push(p);
      },
    },
  });
  return passes;
}

describe('Stage 2B RenderPath pipeline composers', () => {
  it('Mobile1PassForward emits 1-Pass Forward + fused Vello UI with zero present-copy', () => {
    const p = createMobile1PassForwardPipeline({
      hasDynamicShadows: () => false,
      fusedNativeUiBg: true,
    });
    const passes = collectPasses(p, 'mobile-1pass-forward', 7);
    expect(passes.map((x) => x.id)).toEqual(['standard-forward-direct', 'vello-native-ui-fused']);
    expect(passes[0].reads).toEqual(['shadowAtlas']);
  });

  it('DesktopForward inserts opt-in fullscreen PostProcessing feature between transparent and tonemap', () => {
    let executedWgsl = '';
    const post = createCustomFullscreenFeature({
      id: 'three-tsl-bloom',
      order: RENDER_PATH_ORDER.POST,
      wgsl: '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
      reads: ['sceneColor'],
      writes: ['sceneColor'],
      onExecute(_ctx, wgsl) {
        executedWgsl = wgsl;
      },
    });
    const p = createDesktopForwardPipeline({
      enablePrepass: true,
      hasDynamicShadows: () => true,
      hasTransparent: () => true,
      features: [post],
    });
    const passes = collectPasses(p, 'desktop-forward');
    expect(passes.map((x) => x.id)).toEqual([
      'standard-shadow-csm',
      'standard-depth-prepass',
      'standard-forward-opaque',
      'standard-forward-transparent',
      'three-tsl-bloom',
      'standard-tonemap-output',
    ]);
    passes[4].execute?.();
    expect(executedWgsl).toContain('fs_main');
  });

  it('Deferred pipeline skips disabled built-in water/cloud features cleanly', () => {
    let waterSetup = 0;
    const water = createOptInFeature(
      'builtin-water',
      RENDER_PATH_ORDER.TRANSPARENT + 10,
      () => false,
      () => {
        waterSetup += 1;
      },
    );
    const p = createDeferredPipeline({
      hasDynamicShadows: () => false,
      hasTransparent: () => false,
      features: [water],
    });
    const passes = collectPasses(p, 'deferred');
    expect(waterSetup).toBe(0);
    expect(passes.map((x) => x.id)).toEqual([
      'standard-gbuffer',
      'standard-deferred-lighting',
      'standard-tonemap-output',
    ]);
  });
});
