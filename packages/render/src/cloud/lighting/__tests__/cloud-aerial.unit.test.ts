import {
  type KernelAssetApi,
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelShaderProgramDesc,
  type KernelStandardPipelineFrame,
  ok,
  SkyPass,
  TemporalHistoryPool,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { cloudCaps, volumeLayer } from '../../__tests__/volume.fixture';
import { createCloudKernelFeature } from '../../kernel-feature';

interface GraphPass {
  readonly reads?: readonly string[];
  readonly colorAttachments?: readonly { target: string }[];
  readonly textureReads?: readonly string[];
}
interface Options {
  mode?: number;
  direct?: boolean;
  ortho?: boolean;
  capture?: boolean;
  highQuality?: boolean;
  atmosphere?: boolean;
  enabled?: boolean;
  refraction?: boolean;
  compute?: boolean;
}

function install(options: Options = {}) {
  const names: string[] = [];
  const passes = new Map<string, GraphPass>();
  const programs: KernelShaderProgramDesc[] = [];
  let next = 1;
  const assets = {
    createSampler: () => ok(++next),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc: KernelShaderProgramDesc) => {
      programs.push(desc);
      return ok(++next);
    },
    destroyShaderProgram: () => ok(undefined),
  } as unknown as KernelAssetApi;
  const feature = createCloudKernelFeature(assets, {
    capabilities: { ...cloudCaps, rg16floatStorageLoad: true, compute: options.compute ?? true },
    historyPool: new TemporalHistoryPool(assets),
  }).unwrap();
  const layer = volumeLayer(
    {},
    {
      mode: options.mode ?? 0,
      volumetricRenderTarget: !options.direct,
      enableAerialPerspectiveSampling: options.enabled ?? true,
      highQualityAerialPerspective: options.highQuality ?? true,
    },
  );
  feature.setLayer(layer).unwrap();
  const add = (name: string, pass: GraphPass) => {
    names.push(name);
    passes.set(name, pass);
    return ok(undefined);
  };
  const graph = {
    view: (handle: string) => handle,
    createTexture: (name: string) => ok(name),
    importTexture: (name: string) => ok(name),
    addRasterPass: add,
    addComputePass: add,
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  const extraMeta: Record<string, unknown> = {
    cloudDirect: !!options.ortho || !!options.capture,
    cloudReflection: !!options.capture,
  };
  const targets = {
    sceneExtent: { width: 1287, height: 724 },
    sceneDepth: 'depth',
    sceneColor: 'scene',
    extraMeta,
    setExtraMeta(key: string, value: unknown) {
      extraMeta[key] = value;
    },
    extras: {
      ...(options.refraction ? { 'cloud-water-depth': 'water-depth' } : {}),
      atmosphere:
        options.atmosphere === false
          ? undefined
          : {
              transmittance: 'transmittance',
              multipleScattering: 'multiple',
              distantSkyLight: 'distant',
              isFastAerialPerspective: () => true,
              hasAerialPerspective: () => true,
              supportsCompute: true,
              aerialFast: 'aerialLut',
            },
    },
  } as unknown as KernelPipelineTargets;
  try {
    if (options.refraction) {
      const draw = feature.feature
        .installBeforeWater?.(graph, targets, 'backdrop' as never)
        .unwrap();
      names.push('water');
      draw?.().unwrap();
    } else feature.feature.install(graph, targets).unwrap();
    return { names, passes, programs };
  } finally {
    feature.dispose();
  }
}

describe('high quality aerial perspective on clouds', () => {
  it.each([0, 1, 2, 3])('integrates after a single march and before mode %i consumers', (mode) => {
    const { names, passes, programs } = install({ mode, refraction: true });
    expect(names.filter((name) => name === SkyPass.cloudTrace)).toHaveLength(1);
    const air = names.indexOf(SkyPass.cloudAerialPerspective);
    expect(air).toBe(names.indexOf(SkyPass.cloudTrace) + 1);
    expect(names.indexOf(SkyPass.cloudRefraction)).toBeGreaterThan(air);
    expect(names.indexOf('water')).toBeGreaterThan(names.indexOf(SkyPass.cloudRefraction));
    expect(names.indexOf(SkyPass.cloudResolve)).toBeGreaterThan(names.indexOf('water'));
    const ap = passes.get(SkyPass.cloudAerialPerspective);
    expect(ap?.reads).toEqual(
      expect.arrayContaining(['cloud.trace.depth', 'cloud.trace.color', 'multiple']),
    );
    expect(ap?.colorAttachments?.map((a) => a.target)).toEqual(
      mode === 0 ? ['cloud.aerial.color', 'cloud.aerial.closest'] : ['cloud.aerial.color'],
    );
    const consumer =
      mode === 0 || mode === 2 ? SkyPass.cloudReconstruction : SkyPass.cloudRefraction;
    expect(passes.get(consumer)?.reads).toEqual(
      expect.arrayContaining(['cloud.aerial.color', 'cloud.trace.depth']),
    );
    expect(passes.get(SkyPass.cloudTrace)?.textureReads).not.toContain('aerialLut');
    const program = programs.find((desc) => desc.label?.includes('.aerial.'));
    expect(program?.code).toContain('fn cloud_integrate_air(');
    expect(program?.code).not.toContain('fn volumeSample(');
  });

  it('preserves ordinary, disabled, missing-atmosphere and reflection paths', () => {
    for (const options of [
      { highQuality: false },
      { enabled: false },
      { atmosphere: false },
      { capture: true },
    ]) {
      const { names, passes } = install(options);
      expect(names).not.toContain(SkyPass.cloudAerialPerspective);
      const trace = passes.get(SkyPass.cloudTrace);
      if (options.atmosphere !== false)
        expect(trace?.reads ?? trace?.textureReads).toContain('aerialLut');
      if (options.capture) expect(trace?.colorAttachments?.[0]?.target).toBe('scene');
    }
  });

  it('defers direct scene blending until the air pass, including ortho and non-compute views', () => {
    for (const options of [{ direct: true }, { ortho: true }, { direct: true, compute: false }]) {
      const { names, passes } = install(options);
      expect(names).toEqual([SkyPass.cloudTrace, SkyPass.cloudAerialPerspective]);
      expect(passes.get(SkyPass.cloudTrace)?.colorAttachments?.map((a) => a.target)).toEqual([
        'cloud.trace.color',
        'cloud.trace.depth',
      ]);
      expect(passes.get(SkyPass.cloudAerialPerspective)?.colorAttachments?.[0]?.target).toBe(
        'scene',
      );
    }
  });
});
