import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { autoExposurePlugin } from '../plugins/auto-exposure.js';

const testSlots = new RenderPluginSlotRegistry();
mountRenderPluginsSync(testSlots, [autoExposurePlugin]);

describe('createKernelStandardPipeline windowed + readback graph compilation', () => {
  it('compiles cleanly without resource conflict when headless=false, hasReadback=true, fxaaEnabled=false', () => {
    const pipeline = createKernelStandardPipeline({
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      hasExternalOutputTarget: false,
      directTargetOutput: false,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 1024,
      shadowAtlasHeight: 1024,
      hasSkybox: false,
      sampleCount: 1,
      aoEnabled: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: true,
    });

    const compiled = compileKernelRenderPipeline(pipeline, [], {
      surfaceSize: { width: 1280, height: 720 },
    });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      const passNames = compiled.value.inspect().passes.map((p) => p.name);
      expect(passNames).toContain('standard-grade');
      expect(passNames).toContain('standard-readback');
    }
  });

  it('still compiles cleanly in windowed non-readback mode (canLoadOutput=true)', () => {
    const pipeline = createKernelStandardPipeline({
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      hasExternalOutputTarget: false,
      directTargetOutput: false,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 1024,
      shadowAtlasHeight: 1024,
      hasSkybox: false,
      sampleCount: 1,
      aoEnabled: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: false,
    });

    const compiled = compileKernelRenderPipeline(pipeline, [], {
      surfaceSize: { width: 1280, height: 720 },
    });
    expect(compiled.ok).toBe(true);
  });

  it('skips built-in standard-tonemap and standard-ldr-color when an enabled post feature sets replacesTonemap', () => {
    const pipeline = createKernelStandardPipeline({
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      hasExternalOutputTarget: false,
      directTargetOutput: false,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 1024,
      shadowAtlasHeight: 1024,
      hasSkybox: false,
      sampleCount: 1,
      aoEnabled: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: false,
    });

    const compiled = compileKernelRenderPipeline(
      pipeline,
      [
        {
          name: 'custom.post.tonemap-replacement',
          stage: 'post',
          replacesTonemap: true,
          install(builder, targets) {
            builder.addRasterPass('custom-tonemap-post', {
              reads: [targets.sceneColor],
              colorAttachments: [{ target: targets.outputTarget, loadOp: 'clear' }],
              encode() {},
            });
            return ok(undefined);
          },
        },
      ],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      const info = compiled.value.inspect();
      const passNames = info.passes.map((p) => p.name);
      const resourceNames = info.resources.map((r) => r.name);
      expect(passNames).toContain('custom-tonemap-post');
      expect(passNames).not.toContain('standard-grade');
      expect(resourceNames).not.toContain('standard-ldr-color');
    }
  });

  it('retains built-in standard-tonemap when a post feature does not set replacesTonemap', () => {
    const pipeline = createKernelStandardPipeline({
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      hasExternalOutputTarget: false,
      directTargetOutput: false,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 1024,
      shadowAtlasHeight: 1024,
      hasSkybox: false,
      sampleCount: 1,
      aoEnabled: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: false,
    });

    const compiled = compileKernelRenderPipeline(
      pipeline,
      [
        {
          name: 'custom.post.overlay-only',
          stage: 'post',
          install(builder, targets) {
            builder.addRasterPass('custom-overlay-post', {
              reads: [targets.sceneColor],
              colorAttachments: [{ target: targets.outputTarget, loadOp: 'load' }],
              encode() {},
            });
            return ok(undefined);
          },
        },
      ],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      const info = compiled.value.inspect();
      const passNames = info.passes.map((p) => p.name);
      const resourceNames = info.resources.map((r) => r.name);
      expect(passNames).toContain('standard-grade');
      expect(passNames).toContain('custom-overlay-post');
      expect(resourceNames).toContain('standard-post-encoded-ldr');
    }
  });
});

it.each([
  false,
  true,
])('isolates the original HDR readback from local gain and its Bloom branch (%s)', (enabled) => {
  const pipeline = createKernelStandardPipeline(
    {
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      headless: false,
      hasExternalOutputTarget: false,
      directTargetOutput: false,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 1024,
      shadowAtlasHeight: 1024,
      hasSkybox: false,
      sampleCount: 1,
      aoEnabled: false,
      surfaceWidth: 3840,
      surfaceHeight: 2160,
      localExposure: enabled ? 'fast' : undefined,
      bloomEnabled: true,
      bloomPrefilter: true,
      fxaaEnabled: false,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: true,
    },
    { slots: testSlots },
  );

  const info = compileKernelRenderPipeline(pipeline, [], {
    surfaceSize: { width: 3840, height: 2160 },
  })
    .unwrap()
    .inspect();
  const local = info.passes.filter((p) => p.name.startsWith('local-exposure-'));
  expect(local.length).toBe(enabled ? 9 : 0);
  expect(
    info.dependencies.some(
      (d) => d.fromPass === 'local-exposure-scene' && d.toPass === 'standard-grade',
    ),
  ).toBe(enabled);
  expect(
    info.dependencies.some(
      (d) => d.fromPass === 'local-exposure-bloom' && d.toPass === 'bloom-prefilter',
    ),
  ).toBe(enabled);
  expect(
    info.dependencies.some(
      (d) => d.fromPass === 'local-exposure-scene' && d.toPass === 'standard-hdr-readback',
    ),
  ).toBe(false);
  if (enabled) {
    expect(info.resources.find((r) => r.name === 'local-exposure-log')).toMatchObject({
      width: 120,
      height: 68,
      format: 'r16float',
    });
    expect(info.resources.find((r) => r.name === 'local-exposure-blur-x')).toMatchObject({
      width: 60,
      height: 68,
    });
  }
});
