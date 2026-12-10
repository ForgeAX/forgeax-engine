import {
  createKernelStandardPipeline,
  KernelRenderGraphBuilder,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { freezeRenderProfile, validateRenderProfile } from '../assembly/renderer-profile';
import { AmbientOcclusion } from '../components/ambient-occlusion';
import { MaterialResource } from '../material-resource';
import { DEFAULT_STANDARD_PROFILE, XR_MOBILE_FORWARD_PROFILE } from '../pipeline/standard-profile';
import { defaultMaterialSnapshot } from '../render-system-extract';

function compileStandard(overrides: Partial<KernelStandardGraphTopology> = {}) {
  const topology: KernelStandardGraphTopology = {
    hdrFormat: 'rgba16float',
    outputFormat: 'bgra8unorm',
    headless: false,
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
  const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  const built = createKernelStandardPipeline(topology).build(builder, []);
  if (!built.ok) return built;
  return builder.compile({ surfaceSize: { width: 320, height: 180 } });
}

describe('camera & Standard profile contract', () => {
  it('leaves omitted camera AO parameters inherited', () => {
    expect(AmbientOcclusion.fields.intensity.default).toBe(-1);
  });

  it('tracks SLW vs Standard surface models cleanly in MaterialResource', () => {
    const water = new MaterialResource({
      ...defaultMaterialSnapshot(),
      surfaceModel: 'single-layer-water',
    });
    const standard = new MaterialResource({
      ...defaultMaterialSnapshot(),
      surfaceModel: 'standard',
    });
    expect(water.snapshot.surfaceModel).toBe('single-layer-water');
    expect(standard.snapshot.surfaceModel).toBe('standard');
  });

  it('validates Standard profile fields and rejects invalid AO payloads such as NaN power', () => {
    expect(DEFAULT_STANDARD_PROFILE.renderPath).toBe('forward');
    expect(DEFAULT_STANDARD_PROFILE.forwardPrepass).toBe(true);
    expect(DEFAULT_STANDARD_PROFILE.directOutput).toBe(false);
    expect(validateRenderProfile(DEFAULT_STANDARD_PROFILE)).toBeUndefined();
    expect(validateRenderProfile(XR_MOBILE_FORWARD_PROFILE)).toBeUndefined();

    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        forwardPrepass: 'off' as unknown as boolean,
      }),
    ).toContain('forwardPrepass');

    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        visibleSurface: true,
      }),
    ).toContain('deferred');

    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        ambientOcclusion: {
          enabled: true,
          method: 'gtao',
          power: Number.NaN,
        },
      }),
    ).toBeDefined();

    const frozen = freezeRenderProfile({
      ...DEFAULT_STANDARD_PROFILE,
      ambientOcclusion: { enabled: true, method: 'gtao', gtao: { downsample: true } },
    });
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.ambientOcclusion)).toBe(true);
    expect(Object.isFrozen(frozen.ambientOcclusion.gtao)).toBe(true);
  });

  it('rejects 4x MSAA on Standard Deferred while admitting 4x MSAA on Standard Forward with SLW', () => {
    const deferredMsaa = compileStandard({ deferredPath: true, sampleCount: 4 });
    expect(deferredMsaa.ok).toBe(false);

    const forwardSlwMsaa = compileStandard({
      deferredPath: false,
      sampleCount: 4,
      hasSingleLayerMedium: true,
      hasWaterSlw: true,
      aoEnabled: true,
    });
    expect(forwardSlwMsaa.ok).toBe(true);
    if (!forwardSlwMsaa.ok) return;
    const info = forwardSlwMsaa.value.inspect();
    expect(info.resources.find((r) => r.name === 'standard-hdr-msaa')?.sampleCount).toBe(4);
    expect(info.passes.map((p) => p.name)).toContain('standard-forward-opaque');
  });

  it('honors forwardPrepass: false and WebGL2 MSAA centerOnly without downgrading main sampleCount', () => {
    const noPrepass = compileStandard({
      forwardPrepass: false,
      sampleCount: 4,
      aoEnabled: true,
    });
    expect(noPrepass.ok).toBe(true);
    if (noPrepass.ok) {
      const names = noPrepass.value.inspect().passes.map((p) => p.name);
      expect(names).not.toContain('standard-scene-surface-data');
      expect(names).not.toContain('standard-depth-prepass');
      expect(names).not.toContain('forward-screen-depth-resolve');
      expect(names).not.toContain('standard-scene-surface-center');
      const opaque = noPrepass.value
        .inspect()
        .passes.find((p) => p.name === 'standard-forward-opaque');
      expect(opaque?.depthAttachment?.loadOp).toBe('clear');
    }

    // WebGL2 MSAA (`supportsScene4Bgl: false`) with depth consumer uses 1x center prepass and keeps 4x MSAA main.
    const webgl2Msaa = compileStandard({
      forwardPrepass: true,
      sampleCount: 4,
      supportsScene4Bgl: false,
      supportsCompute: false,
      aoEnabled: true,
    });
    expect(webgl2Msaa.ok).toBe(true);
    if (webgl2Msaa.ok) {
      const info = webgl2Msaa.value.inspect();
      const names = info.passes.map((p) => p.name);
      expect(names).toContain('standard-scene-surface-center');
      expect(names).not.toContain('standard-scene-surface-data');
      expect(names).not.toContain('forward-screen-depth-resolve');
      expect(info.resources.find((r) => r.name === 'standard-hdr-msaa')?.sampleCount).toBe(4);
      expect(info.resources.find((r) => r.name === 'standard-scene-depth')?.sampleCount).toBe(4);
    }
  });
});
