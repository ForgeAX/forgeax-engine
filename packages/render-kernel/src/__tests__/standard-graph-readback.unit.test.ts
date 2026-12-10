import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';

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
      const passNames = compiled.value.passes.map((p) => p.name);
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
              textureReads: [targets.sceneColor],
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
              textureReads: [targets.sceneColor],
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
