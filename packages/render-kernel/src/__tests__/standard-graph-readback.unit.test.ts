import { describe, expect, it } from 'vitest';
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
      expect(passNames).toContain('standard-tonemap');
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
});
