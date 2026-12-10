import {
  createKernelStandardPipeline,
  KernelRenderGraphBuilder,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { validateRenderProfile } from '../assembly/renderer-profile';
import { DEFAULT_STANDARD_PROFILE, XR_MOBILE_FORWARD_PROFILE } from '../pipeline/standard-profile';
import { admitSsrSpatial } from '../ssr/admission';

function baseDirectTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: false,
    directTargetOutput: true,
    directOutputMergedPass: true,
    forwardPrepass: false,
    supportsScene4Bgl: true,
    supportsCompute: true,
    supportsDepth32FloatStencil8: true,
    hasShadowLight: false,
    shadowAtlasDim: 512,
    hasSkybox: false,
    hasTransparent: true,
    bloomEnabled: false,
    fxaaEnabled: false,
    ...overrides,
  };
}

function compileDirect(overrides: Partial<KernelStandardGraphTopology> = {}) {
  const topology = baseDirectTopology(overrides);
  const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  createKernelStandardPipeline(topology).build(builder, []).unwrap();
  return builder.compile({ surfaceSize: { width: 640, height: 360 } });
}

describe('Forward directOutput contract', () => {
  it('validates directOutput only on Standard Forward', () => {
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        directOutput: true,
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'deferred',
        directOutput: true,
      }),
    ).toContain('Standard forward');
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        directOutput: 'yes' as unknown as boolean,
      }),
    ).toContain('boolean');
  });

  it('publishes XR_MOBILE_FORWARD_PROFILE with directOutput enabled and forwardPrepass disabled', () => {
    expect(XR_MOBILE_FORWARD_PROFILE.renderPath).toBe('forward');
    expect(XR_MOBILE_FORWARD_PROFILE.directOutput).toBe(true);
    expect(XR_MOBILE_FORWARD_PROFILE.forwardPrepass).toBe(false);
    expect(XR_MOBILE_FORWARD_PROFILE.ambientOcclusion.enabled).toBe(false);
    expect(validateRenderProfile(XR_MOBILE_FORWARD_PROFILE)).toBeUndefined();
  });

  it('compiles 1x directOutput straight into the display surface with depth discard and zero post passes', () => {
    const compiled = compileDirect();
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const passNames = info.passes.map((pass) => pass.name);
    const resourceNames = info.resources.map((res) => res.name);

    expect(passNames).toContain('standard-forward-direct');
    expect(
      passNames.filter((name) =>
        /^(standard-scene-surface|standard-depth-prepass|standard-forward-depth-prepass|standard-tonemap|standard-bloom|standard-fxaa|standard-ssao|standard-gtao|standard-ssr|hzb-)/.test(
          name,
        ),
      ),
    ).toEqual([]);
    expect(resourceNames).not.toContain('standard-hdr-color');
    expect(resourceNames).not.toContain('standard-hdr-msaa');

    const directPass = info.passes.find((pass) => pass.name === 'standard-forward-direct');
    expect(directPass?.colorAttachments).toHaveLength(1);
    expect(directPass?.colorAttachments?.[0]?.target).toBe('standard-swapchain');
    expect(directPass?.colorAttachments?.[0]?.storeOp).toBe('store');
    expect(directPass?.depthAttachment?.loadOp).toBe('clear');
    expect(directPass?.depthAttachment?.storeOp).toBe('discard');
  });

  it('compiles 4x MSAA directOutput with surface-format MSAA resolving directly into the display surface', () => {
    const compiled = compileDirect({
      outputFormat: 'bgra8unorm',
      sampleCount: 4,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const rasterPassNames = info.passes
      .filter((pass) => pass.kind === 'raster')
      .map((pass) => pass.name);

    expect(rasterPassNames).toEqual(['standard-forward-direct']);
    expect(info.resources.find((r) => r.name === 'standard-hdr-color')).toBeUndefined();
    expect(info.resources.find((r) => r.name === 'standard-direct-msaa-0')).toMatchObject({
      format: 'bgra8unorm',
      sampleCount: 4,
    });

    const directPass = info.passes.find((pass) => pass.name === 'standard-forward-direct');
    expect(directPass?.colorAttachments?.[0]).toMatchObject({
      target: 'standard-direct-msaa-0',
      resolveTarget: 'standard-swapchain',
      loadOp: 'clear',
      storeOp: 'discard',
    });
    expect(directPass?.depthAttachment).toMatchObject({
      loadOp: 'clear',
      storeOp: 'discard',
    });
  });

  it('uses an 8-bit headless/readback output target without HDR intermediates when capturing directOutput', () => {
    const compiled = compileDirect({
      headless: true,
      hasReadback: true,
      outputFormat: 'rgba8unorm',
      sampleCount: 1,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    expect(info.resources.find((r) => r.name === 'standard-hdr-color')).toBeUndefined();
    expect(info.resources.find((r) => r.name === 'standard-output')).toMatchObject({
      format: 'rgba8unorm',
      sampleCount: 1,
    });
    const names = info.passes.map((p) => p.name);
    expect(names).toContain('standard-forward-direct');
    expect(names).toContain('standard-readback');
  });

  it('reports forward-direct-output in SSR spatial admission', () => {
    const admission = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: { maxDistance: 10, thickness: 0.2, maxRoughness: 0.5 },
      },
      environment: {
        lane: 'forward',
        directOutput: true,
        forwardPrepass: true,
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: {
          compute: true,
          storageTexture: true,
          rgba16floatRenderable: true,
          r32floatSampledStorage: true,
        },
      },
    });
    expect(admission.status).toBe('fallback-only');
    expect(admission.failure?.detail.reason).toBe('forward-direct-output');
  });
});
