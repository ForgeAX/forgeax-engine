import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type { KernelRenderFeature } from '../graph/types.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';

function makeTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    supportsScene4Bgl: true,
    supportsCompute: true,
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    surfaceWidth: 640,
    surfaceHeight: 360,
    ...overrides,
  };
}

describe('UE 5.9 Forward MSAA SceneTextures.Color.Target (msaaColor) + 1x safety-net resync', () => {
  it('exposes targets.msaaColor under 4x MSAA and emits ZERO resync passes when after-opaque blends directly onto msaaColor (UE 5.9 cloud/sky path)', () => {
    const ueNativeCloudFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.volumetric-cloud',
      stage: 'after-opaque',
      install(builder, t) {
        expect(t.msaaColor).toBeDefined();
        return builder.addRasterPass('cloud-layer-resolve', {
          colorAttachments: [
            {
              target: t.msaaColor ?? t.currentColor ?? t.sceneColor,
              resolveTarget: t.currentColor ?? t.sceneColor,
              loadOp: 'load',
              storeOp: 'auto',
            },
          ],
          encode() {},
        });
      },
    };

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeTopology({ sampleCount: 4, hasTransparent: true })),
      [ueNativeCloudFeature],
      { surfaceSize: { width: 640, height: 360 } },
    ).unwrap();
    const passNames = compiled.inspect().passes.map((p) => p.name);

    const cloudIdx = passNames.indexOf('cloud-layer-resolve');
    const transpIdx = passNames.indexOf('standard-forward-transparent');
    expect(cloudIdx).toBeGreaterThanOrEqual(0);
    expect(transpIdx).toBeGreaterThan(cloudIdx);
    // Zero extra blit pass when blending directly onto msaaColor (UE 5.9 SceneTextures.Color.Target)
    expect(passNames).not.toContain('standard-msaa-color-resync-transparent');

    const cloudPass = compiled.inspect().passes.find((p) => p.name === 'cloud-layer-resolve');
    expect(cloudPass?.colorAttachments?.[0]?.target).toBe('standard-hdr-msaa');
  });

  it('automatically inserts standard-msaa-color-resync-transparent when a 1x after-opaque feature swaps currentColor via setCurrentColor', () => {
    const swapFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.custom-after-opaque',
      stage: 'after-opaque',
      install(builder, t) {
        const out = builder
          .createTexture('custom-after-opaque-out', { format: 'rgba16float' })
          .unwrap();
        const pass = builder.addRasterPass('custom-after-opaque-pass', {
          reads: [t.currentColor ?? t.sceneColor],
          colorAttachments: [{ target: out, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        });
        if (!pass.ok) return pass;
        t.setCurrentColor?.(out);
        return ok(undefined);
      },
    };

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeTopology({ sampleCount: 4, hasTransparent: true })),
      [swapFeature],
      { surfaceSize: { width: 640, height: 360 } },
    ).unwrap();
    const info = compiled.inspect();
    const resyncPass = info.passes.find((p) => p.name === 'standard-msaa-color-resync-transparent');
    expect(resyncPass).toBeDefined();
    expect(resyncPass?.colorAttachments?.[0]?.target).toBe('standard-hdr-msaa');
    expect(
      info.dependencies.some(
        (d) =>
          d.fromPass === 'custom-after-opaque-pass' &&
          d.toPass === 'standard-msaa-color-resync-transparent' &&
          d.resource === 'custom-after-opaque-out',
      ),
    ).toBe(true);
  });

  it('omits resync pass when no after-opaque feature writes to 1x color or when sampleCount is 1', () => {
    const msaaNoMidColor = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeTopology({ sampleCount: 4, hasTransparent: true })),
      [],
      { surfaceSize: { width: 640, height: 360 } },
    ).unwrap();
    expect(msaaNoMidColor.inspect().passes.map((p) => p.name)).not.toContain(
      'standard-msaa-color-resync-transparent',
    );

    const cloudFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.volumetric-cloud',
      stage: 'after-opaque',
      install(builder, t) {
        expect(t.msaaColor).toBeUndefined();
        return builder.addRasterPass('cloud-layer-resolve', {
          colorAttachments: [
            { target: t.currentColor ?? t.sceneColor, loadOp: 'load', storeOp: 'store' },
          ],
          encode() {},
        });
      },
    };
    const singleSample = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeTopology({ sampleCount: 1, hasTransparent: true })),
      [cloudFeature],
      { surfaceSize: { width: 640, height: 360 } },
    ).unwrap();
    expect(singleSample.inspect().passes.map((p) => p.name)).not.toContain(
      'standard-msaa-color-resync-transparent',
    );
  });
});
