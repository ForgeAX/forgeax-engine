import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { BINDING_KIND_SCENE_RT_TRIANGLES, FrameRecorder } from '../command-stream.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

describe('DynamicGi HWRT feature topology on the standard kernel graph', () => {
  it('installs DynamicGiKernelFeature 5-pass HWRT GI & Reflections topology onto standard KernelRenderGraph', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      raysPerProbe: 2,
      giIntensity: 1.2,
      reflectionsIntensity: 0.9,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) return;

    const pipeline = createKernelStandardPipeline({
      supportsScene4Bgl: true,
      mrtGBuffer: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      sampleCount: 1,
      hasShadow: false,
      hasSkybox: false,
      hasEnvBackground: false,
      hasTransparent: false,
      hasBloom: false,
      hasSsao: false,
      hasFxaa: false,
      hasUiOverlay: false,
      hasDebugLines: false,
      hasReadback: false,
      headless: false,
    });
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const buildRes = pipeline.build(builder, [dynamicGiRes.value.feature]);
    expect(buildRes.ok).toBe(true);
    const compiledRes = builder.compile({ surfaceSize: { width: 320, height: 180 } });
    expect(compiledRes.ok).toBe(true);
    if (!compiledRes.ok) return;

    const info = compiledRes.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    expect(passNames).toContain('dynamic-gi.hzb');
    expect(passNames).toContain('dynamic-gi.short-ao');
    //single full-res Short-Range AO +
    // Bent-Normal temporal pass inside gi-resolve (no redundant half-res short-ao-temporal EMA).
    expect(passNames).not.toContain('dynamic-gi.short-ao-temporal');
    expect(passNames).toContain('dynamic-gi.rc-mark-used');
    expect(passNames).toContain('dynamic-gi.rc-mark-used-translucency');
    expect(passNames).toContain('dynamic-gi.tv-trace-hwrt');
    expect(passNames).toContain('dynamic-gi.tv-integrate');
    expect(passNames).toContain('dynamic-gi.rc-probe-offset');
    expect(passNames).toContain('dynamic-gi.rc-trace');
    expect(passNames).toContain('dynamic-gi.rc-filter');
    expect(passNames).toContain('dynamic-gi.rc-finalize');
    expect(passNames).toContain('dynamic-gi.sp-place');
    expect(passNames).toContain('dynamic-gi.sp-adaptive-mark');
    expect(passNames).toContain('dynamic-gi.sp-adaptive-spawn');
    expect(passNames).toContain('dynamic-gi.sp-gather');
    expect(passNames).toContain('dynamic-gi.sp-setup-indirect');
    expect(passNames).toContain('dynamic-gi.sp-trace-hwrt');
    expect(passNames).toContain('dynamic-gi.sp-composite');
    expect(passNames).toContain('dynamic-gi.sp-oct-mip');
    expect(passNames).toContain('dynamic-gi.sp-project');
    expect(passNames).toContain('dynamic-gi.gi-resolve');
    expect(passNames).toContain('dynamic-gi.refl-trace');
    expect(passNames).toContain('dynamic-gi.refl-setup-indirect');
    expect(passNames).toContain('dynamic-gi.refl-trace-hwrt');
    expect(passNames).toContain('dynamic-gi.refl-resolve');
    expect(passNames).toContain('dynamic-gi.refl-denoise');
    expect(passNames).toContain('dynamic-gi.refl-spatial');
    expect(passNames).toContain('dynamic-gi.composite');

    const hasProbeRadianceDependency = (from: string, to: string, texture: string) =>
      info.dependencies.some(
        (dependency) =>
          dependency.kind === 'RAW' &&
          dependency.resource === `dynamic-gi.${texture}` &&
          dependency.fromPass === `dynamic-gi.${from}` &&
          dependency.toPass === `dynamic-gi.${to}`,
      );
    expect(hasProbeRadianceDependency('sp-composite', 'sp-filter-oct0', 'sp-oct')).toBe(true);
    expect(hasProbeRadianceDependency('sp-filter-oct0', 'sp-filter-oct1', 'sp-oct-filt')).toBe(
      true,
    );
    expect(hasProbeRadianceDependency('sp-filter-oct1', 'sp-filter-oct2', 'sp-oct')).toBe(true);
    expect(hasProbeRadianceDependency('sp-filter-oct2', 'sp-project', 'sp-oct-hist-write')).toBe(
      true,
    );
    expect(hasProbeRadianceDependency('sp-filter-oct2', 'sp-oct-mip', 'sp-oct-hist-write')).toBe(
      true,
    );

    // Verify runtime parameter updates & history reset work cleanly without recompiling graph.
    dynamicGiRes.value.setParams({
      giEnabled: true,
      mode: 'irradiance-field',
      reflectionsEnabled: false,
      giIntensity: 1.5,
      raysPerProbe: 4,
    });
    dynamicGiRes.value.resetHistory();

    // Verify BINDING_KIND_SCENE_RT_TRIANGLES (8) encodes cleanly on FrameRecorder.
    const rec = new FrameRecorder();
    rec.reset();
    rec.beginBindingSet().bindSceneTlas(0).bindSceneRtInstances(1).bindSceneRtTriangles(2).finish();
    const words = rec.commandSlice;
    expect(words[9]).toBe((BINDING_KIND_SCENE_RT_TRIANGLES << 16) | 2);

    dynamicGiRes.value.dispose();
    historyPool.dispose();
    kernel.dispose();
    // Keep unused type reference alive for compile-time verification.
    const _frameTypeCheck: KernelStandardPipelineFrame | undefined = undefined;
    expect(_frameTypeCheck).toBeUndefined();
  });
});
