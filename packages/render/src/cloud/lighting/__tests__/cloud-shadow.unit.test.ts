import {
  type BindingSetBuilder,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelPipelineTargets,
  ok,
  TemporalHistoryPool,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { preprocessWgslDefines } from '@forgeax/engine-shader';
import { CLOUD_SHADOW_FILTER_WGSL, CLOUD_WGSL } from '@forgeax/engine-shader/embedded/cloud';
import { RENDER_CLOUD_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-cloud';
import { describe, expect, it } from 'vitest';
import { cloudCaps, cloudFrame, volumeLayer } from '../../__tests__/volume.fixture';
import type { CloudRenderContext } from '../../kernel-types';
import { cloudAerialWgsl, cloudTraceWgsl, cloudVolumeWgsl } from '../../kernel-wgsl';
import type { CloudMapSettings, CloudRgb } from '../environment';
import { CLOUD_AERIAL_FLOATS, CLOUD_LIGHT_FLOATS, CloudLighting } from '../lighting';
import { projectCloudMap } from '../shadow';
import { cloudLightingLayout } from '../wgsl';

const settings: CloudMapSettings = {
  strength: 1,
  extentMeters: 150000,
  resolution: 512,
  sampleScale: 1,
  atmosphereStrength: 1,
  surfaceStrength: 1,
  aperture: 0.05,
  biasMeters: 0,
};
function layerWithSun(direction: CloudRgb) {
  const base = volumeLayer();
  const sun = {
    direction,
    index: 0 as const,
    outer: direction,
    ground: direction,
    scattered: direction,
    opaqueShadow: false,
    shadow: settings,
  };
  return { ...base, lighting: { ...base.lighting, sun: [sun, undefined] as const } };
}

describe('cloud maps', () => {
  it('snaps a light-space origin twice and retains fractional sampling near the horizon', () => {
    const layer = layerWithSun([Math.sqrt(0.91), 0.3, 0]);
    const same = projectCloudMap(layer, [0, 0, 0], settings, 0);
    const near = projectCloudMap(layer, [2000, 500, 1500], settings, 0);
    expect(near.origin).toEqual(same.origin);
    expect(near.samples).toBeLessThan(same.samples);
    expect(same.extentMeters).toBe(600000);
    expect(same.depthMeters).toBe(600000);
    expect(same.samples).toBeCloseTo(16 * (1 + 0.2 / 0.3), 9);
    const shifted = projectCloudMap(layer, [20000, 0, 0], settings, 0);
    expect(shifted.anchor).toEqual([20000, 0, 0]);
    for (const axis of [shifted.right, shifted.up]) {
      const uv =
        axis.reduce((s, v, i) => s + v * (shifted.origin[i] ?? 0), 0) / shifted.extentMeters;
      expect(uv * 256).toBeCloseTo(Math.round(uv * 256), 9);
    }
  });

  it('projects SkyAO vertically with the layer depth and its own budget', () => {
    const layer = layerWithSun([1, 0, 0]);
    expect(projectCloudMap(layer, [0, 0, 0], settings, 0).samples).toBe(32);
    const ao = projectCloudMap(layer, [0, 0, 0], settings, 2);
    expect(ao.directionToLight).toEqual([0, 1, 0]);
    expect(ao.depthMeters).toBe(2 * (layer.bottomMeters + layer.thicknessMeters + 20000));
    expect(ao.samples).toBe(layer.rendering.skyAOTraceSampleCount);
  });

  it('validates actual BSM, SkyAO, dual light, fog and split AP shader programs', async () => {
    const wasm = await ensureReady();
    function check(code: string) {
      const valid = wasm.validate(wasm.parse(code));
      valid.free();
    }
    const material = volumeLayer({
      advanced: true,
      octaves: 2,
      conservative: true,
      raymarchShadow: false,
    }).material;
    check(
      [
        cloudVolumeWgsl(material, 'shadow'),
        preprocessWgslDefines(CLOUD_SHADOW_FILTER_WGSL, new Set(['CLOUD_TRACE_SHADOW'])),
        RENDER_WGSL_ASSETS['cloud/kernel/cloud-shadow-trace'],
      ].join('\n'),
    );
    for (const compute of [true, false]) {
      for (const kind of ['CLOUD_SKY_AO', 'CLOUD_SHADOW_TEMPORAL', '']) {
        const flags = new Set([kind]);
        if (compute) flags.add('CLOUD_FILTER_COMPUTE');
        check(
          (compute ? '' : `${CLOUD_WGSL.frame}\n`) +
            preprocessWgslDefines(CLOUD_SHADOW_FILTER_WGSL, flags),
        );
      }
      for (const packed of [true, false])
        for (const split of [true, false]) {
          const targets = {
            extraMeta: {
              cloudOpaque: true,
              cloudAtmosphereOpaque: true,
              cloudLocalLights: true,
              cloudHighQuality: packed && split,
            },
            extras: {
              'volumetric-fog-integrated-3d': {},
              'cloud-opaque-shadow': {},
              'cloud-shadow-0': {},
              'cloud-shadow-1': {},
              'cloud-sky-ao': {},
              ...(split && !packed ? { 'atmo-aerial-ray': {}, 'atmo-aerial-mie': {} } : {}),
              'atmo-ibl-aerial': {},
              atmosphere: {
                supportsCompute: !packed,
                transmittance: {},
                multipleScattering: {},
                distantSkyLight: {},
                isFastAerialPerspective: () => true,
                hasAerialPerspective: () => true,
                packedAerialFast: {},
                aerialFast: {},
              },
            },
          } as unknown as KernelPipelineTargets;
          check(cloudAerialWgsl(targets, compute));
          const layout = cloudLightingLayout('main', targets);
          expect(layout.find((entry) => entry.binding === 23)?.texture?.sampleType).toBe('uint');
          expect(
            cloudLightingLayout('capture', targets).some((entry) => entry.binding === 23),
          ).toBe(false);
          expect(layout.map((t) => t.binding)).toEqual(
            expect.arrayContaining([10, 11, 12, 13, 14, 15, 16, 20, 21, 23]),
          );
          check(
            cloudTraceWgsl(
              material,
              { compute, minMax: compute, direct: false, emptySpace: false },
              targets,
            ),
          );
          check(
            cloudVolumeWgsl(material, 'capture', false, targets) +
              '\n' +
              RENDER_WGSL_ASSETS['cloud/kernel/ibl-cube'],
          );
        }
    }
  });
});

it('binds atmospheric weights, SkyAO and only the directional cascades owned by the actual sun', () => {
  const base = layerWithSun([0, 1, 0]);
  const primary = {
    ...base.lighting.sun[0],
    atmosphereShadowLightIndex: 2,
    shadow: { ...settings, atmosphereStrength: 0.5 },
  };
  const secondary = {
    ...primary,
    index: 1 as const,
    atmosphereShadowLightIndex: 1,
    shadow: { ...settings, atmosphereStrength: 0.25 },
  };
  const layer = {
    ...base,
    rendering: { ...base.rendering, highQualityAerialPerspective: true },
    lighting: {
      ...base.lighting,
      sun: [primary, secondary] as const,
      ambientOcclusion: settings,
      atmosphereSamples: [2, 16, 150] as const,
      skyLuminanceFactor: [0.75, 0.5, 1] as const,
    },
  };
  let id = 1;
  const assets = {
    createTexture: () => ok(++id),
    destroyTexture: () => ok(undefined),
  } as unknown as KernelAssetApi;
  const lighting = new CloudLighting(assets, { layer } as unknown as CloudRenderContext, {
    capabilities: cloudCaps,
    historyPool: new TemporalHistoryPool(assets),
  });
  const extraMeta: Record<string, unknown> = {};
  const targets = {
    extraMeta,
    setExtraMeta: (key: string, value: unknown) => {
      extraMeta[key] = value;
    },
    extras: {
      'cloud-shadow-0': 'sun',
      'cloud-shadow-1': 'moon',
      'cloud-sky-ao': 'sky',
      'cloud-opaque-shadow': 'opaque',
      atmosphere: {
        transmittance: 'trans',
        multipleScattering: 'multi',
        distantSkyLight: 'distant',
        supportsCompute: true,
        packViewUniform: () => {},
        isFastAerialPerspective: () => true,
        hasAerialPerspective: () => true,
      },
    },
  } as unknown as KernelPipelineTargets;
  const textures = new Map<number, string>();
  const set = {
    bindUniformSlice() {},
    bindTexture() {},
    bindSampler() {},
  } as unknown as BindingSetBuilder;
  let light = new Float32Array(0);
  const resources = {
    bindTexture(_: unknown, slot: number, texture: string) {
      textures.set(slot, texture);
    },
    writeUniform(data: Float32Array) {
      if (data.length === CLOUD_AERIAL_FLOATS) light = data.slice();
      return { offset: 0, length: data.byteLength };
    },
  } as unknown as KernelGraphFrameResources;
  try {
    lighting.setLayer(layer).unwrap();
    const layout = lighting.prepareAerial(targets);
    expect(layout).toBeDefined();
    for (const [source, expected] of [
      [0, 0],
      [1, 2],
      [2, 1],
    ] as const) {
      const frame = {
        ...cloudFrame(),
        primaryShadowLightIndex: source,
        hasShadowLight: true,
        cascadeCount: 3,
        forwardPrimaryCascades: 1,
        csmShadowVps: [new Float32Array(16), new Float32Array(16)],
      };
      lighting.bind(set, resources, frame, targets, undefined, layout);
      expect(light[94]).toBe(1);
      expect(Array.from(light.slice(100, 104))).toEqual([2, 16, 150, expected]);
      expect(light[43]).toBe(0.5);
      expect(light[59]).toBe(0.25);
      expect(light[CLOUD_LIGHT_FLOATS + 11]).toBe(1);
      expect(Array.from(light.slice(CLOUD_LIGHT_FLOATS + 16, CLOUD_LIGHT_FLOATS + 19))).toEqual([
        0.75, 0.5, 1,
      ]);
    }
    expect([14, 15, 17, 21, 22].map((slot) => textures.get(slot))).toEqual([
      'sun',
      'moon',
      'sky',
      'opaque',
      'multi',
    ]);
  } finally {
    lighting.dispose();
  }
});
