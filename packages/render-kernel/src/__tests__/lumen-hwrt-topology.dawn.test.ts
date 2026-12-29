import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import { BINDING_KIND_SCENE_RT_TRIANGLES, FrameRecorder } from '../command-stream.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

describe('Lumen HWRT feature topology on the standard kernel graph', () => {
  it('installs LumenHwrtKernelFeature 5-pass HWRT GI & Reflections topology onto standard KernelRenderGraph', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      raysPerProbe: 2,
      giIntensity: 1.2,
      reflectionsIntensity: 0.9,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) return;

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
    const buildRes = pipeline.build(builder, [lumenRes.value.feature]);
    expect(buildRes.ok).toBe(true);
    const compiledRes = builder.compile({ surfaceSize: { width: 320, height: 180 } });
    expect(compiledRes.ok).toBe(true);
    if (!compiledRes.ok) return;

    const info = compiledRes.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    expect(passNames).toContain('lumen-hwrt.hzb');
    expect(passNames).toContain('lumen-hwrt.short-ao');
    // UE 5.9.0 LumenScreenProbeGatherTemporal.usf:511-534: single full-res Short-Range AO +
    // Bent-Normal temporal pass inside gi-resolve (no redundant half-res short-ao-temporal EMA).
    expect(passNames).not.toContain('lumen-hwrt.short-ao-temporal');
    expect(passNames).toContain('lumen-hwrt.rc-mark-used');
    expect(passNames).toContain('lumen-hwrt.rc-mark-used-translucency');
    expect(passNames).toContain('lumen-hwrt.tv-trace-hwrt');
    expect(passNames).toContain('lumen-hwrt.tv-integrate');
    expect(passNames).toContain('lumen-hwrt.rc-probe-offset');
    expect(passNames).toContain('lumen-hwrt.rc-trace');
    expect(passNames).toContain('lumen-hwrt.rc-filter');
    expect(passNames).toContain('lumen-hwrt.rc-finalize');
    expect(passNames).toContain('lumen-hwrt.sp-place');
    expect(passNames).toContain('lumen-hwrt.sp-adaptive-mark');
    expect(passNames).toContain('lumen-hwrt.sp-adaptive-spawn');
    expect(passNames).toContain('lumen-hwrt.sp-gather');
    expect(passNames).toContain('lumen-hwrt.sp-setup-indirect');
    expect(passNames).toContain('lumen-hwrt.sp-trace-hwrt');
    expect(passNames).toContain('lumen-hwrt.sp-composite');
    expect(passNames).toContain('lumen-hwrt.sp-oct-mip');
    expect(passNames).toContain('lumen-hwrt.sp-project');
    expect(passNames).toContain('lumen-hwrt.gi-resolve');
    expect(passNames).toContain('lumen-hwrt.refl-trace');
    expect(passNames).toContain('lumen-hwrt.refl-setup-indirect');
    expect(passNames).toContain('lumen-hwrt.refl-trace-hwrt');
    expect(passNames).toContain('lumen-hwrt.refl-resolve');
    expect(passNames).toContain('lumen-hwrt.refl-denoise');
    expect(passNames).toContain('lumen-hwrt.refl-spatial');
    expect(passNames).toContain('lumen-hwrt.composite');

    const hasProbeRadianceDependency = (from: string, to: string, texture: string) =>
      info.dependencies.some(
        (dependency) =>
          dependency.kind === 'RAW' &&
          dependency.resource === `lumen-hwrt.${texture}` &&
          dependency.fromPass === `lumen-hwrt.${from}` &&
          dependency.toPass === `lumen-hwrt.${to}`,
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
    lumenRes.value.setParams({
      giEnabled: true,
      mode: 'irradiance-field',
      reflectionsEnabled: false,
      giIntensity: 1.5,
      raysPerProbe: 4,
    });
    lumenRes.value.resetHistory();

    // Verify BINDING_KIND_SCENE_RT_TRIANGLES (8) encodes cleanly on FrameRecorder.
    const rec = new FrameRecorder();
    rec.reset();
    rec.beginBindingSet().bindSceneTlas(0).bindSceneRtInstances(1).bindSceneRtTriangles(2).finish();
    const words = rec.commandSlice;
    expect(words[9]).toBe((BINDING_KIND_SCENE_RT_TRIANGLES << 16) | 2);

    lumenRes.value.dispose();
    historyPool.dispose();
    kernel.dispose();
    // Keep unused type reference alive for compile-time verification.
    const _frameTypeCheck: KernelStandardPipelineFrame | undefined = undefined;
    expect(_frameTypeCheck).toBeUndefined();
  });
});
