import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { type KernelRenderFeature, ok } from '@forgeax/engine-render-kernel';
import type { AssetHandle, TextureAsset } from '@forgeax/engine-types';
import { afterEach, expect, it, vi } from 'vitest';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../../cloud/authoring/assets';
import { cloudIdentity } from '../../cloud/authoring/identity';
import {
  cloudMediumModule,
  cloudRendererParameterNames,
} from '../../cloud/authoring/renderer-program';
import {
  CLOUD_RENDERER_UNIFORM_ABI_VERSION,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
} from '../../cloud/contracts';
import {
  CLOUD_KERNEL_FEATURE,
  CLOUD_KERNEL_SHADOW_FEATURE,
  type CloudKernelLayer,
} from '../../cloud/kernel-feature';
import { DirectionalLight } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { worldRenderResources } from '../../resource-scope';
import { type CloudSyncHostAdapter, EcsCloudSync } from '../syncer/cloud-sync';

afterEach(() => vi.restoreAllMocks());

import type { AtmosphereOptics } from '../lighting/ground-solar';

const SUN = { towardSun: [0.3, 0.8, 0.5], color: [1, 1, 1], intensity: 3 } as const;

function harness(
  surfaceCloudShadow = true,
  resolveCloudTexture: CloudSyncHostAdapter['resolveCloudTexture'] = () => undefined,
  requiresShadowPass?: () => boolean,
) {
  const assets = new AssetRegistry();
  assets.installDecoder(cloudMaterialKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
    prepare: (value) => ok(value),
  });
  const world = new World({ assets });
  const layers: (CloudKernelLayer | undefined)[] = [];
  const enabled = new Map<string, boolean>();
  let created = 0;
  const feature = (name: string) => ({ name }) as KernelRenderFeature<never>;
  const host: CloudSyncHostAdapter = {
    enableCloudLayer() {
      created++;
      return ok({
        feature: feature(CLOUD_KERNEL_FEATURE),
        shadowFeature: feature(CLOUD_KERNEL_SHADOW_FEATURE),
        setLayer(layer) {
          layers.push(layer);
          return ok(undefined);
        },
        resetHistory() {},
        ...(requiresShadowPass === undefined ? {} : { requiresShadowPass }),
        inspect: () => ({
          active: layers.at(-1) !== undefined,
          medium: layers.at(-1)?.medium,
          traceSize: [0, 0] as const,
          historyUsed: false,
          historyResets: 0,
          frames: 0,
          shadow: undefined,
          probe: undefined,
        }),
        dispose() {},
      });
    },
    setFeatureEnabled(name, on) {
      enabled.set(name, on);
      return true;
    },
    resolveCloudTexture,
    surfaceCloudShadow,
  };
  const sync = new EcsCloudSync();
  return {
    assets,
    world,
    layers,
    enabled,
    sync,
    created: () => created,
    run: (
      sky?: readonly [number, number, number],
      atmosphere?: AtmosphereOptics,
      quality?: CloudSyncHostAdapter['quality'],
    ) => sync.sync(world, { ...host, quality }, SUN, sky, atmosphere),
  };
}

const quality = (cloudTier: 0 | 1 | 2 | 3 | 4) => ({
  cloudTier,
  cloudShadowSamples: 0,
  cloudSampleScale: 1,
});

it('disables cloud, shadow and texture work on low and restores the authored layer on a live switch', () => {
  const h = harness();
  const owner = h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: { viewSampleCountScale: 2, shadowSamples: 12, shadowMode: 1 },
    })
    .unwrap();
  const apply = (tier: 0 | 1 | 2 | 3 | 4) => h.run(undefined, undefined, quality(tier));
  apply(0);
  expect(h.created()).toBe(0);
  apply(1);
  expect(h.layers.at(-1)).toMatchObject({
    viewDistanceToMaxSamplesMeters: 25000,
    viewSampleCountScale: 2,
    shadowSamples: 12,
    viewMinSamples: 2,
    viewTraceDownsample: 4,
  });
  apply(0);
  expect(h.layers.at(-1)).toBeUndefined();
  for (const id of [CLOUD_KERNEL_FEATURE, CLOUD_KERNEL_SHADOW_FEATURE])
    expect(h.enabled.get(id)).toBe(false);
  for (const tier of [2, 3, 4] as const) {
    apply(tier);
    expect(h.layers.at(-1)?.viewDistanceToMaxSamplesMeters).toBe(15000);
  }
  expect(h.created()).toBe(1);
  for (const id of [CLOUD_KERNEL_FEATURE, CLOUD_KERNEL_SHADOW_FEATURE])
    expect(h.enabled.get(id)).toBe(true);
  h.world.set(owner, VolumetricCloudLayer, { viewDistanceToMaxSamplesMeters: 15000 }).unwrap();
  h.run(undefined, undefined, { cloudTier: 1, cloudSampleScale: 0.5, cloudShadowSamples: 5 });
  expect(h.layers.at(-1)).toMatchObject({
    viewDistanceToMaxSamplesMeters: 15000,
    viewSampleCountScale: 1,
    shadowSamples: 5,
  });
  apply(1);
  expect(h.layers.at(-1)).toMatchObject({ viewSampleCountScale: 2, shadowSamples: 12 });
  h.world.set(owner, VolumetricCloudLayer, { viewDistanceToMaxSamplesMeters: 0 }).unwrap();
  apply(1);
  expect(h.layers.at(-1)?.viewDistanceToMaxSamplesMeters).toBe(25000);
  h.world.set(owner, VolumetricCloudLayer, { enabled: false }).unwrap();
  apply(3);
  expect(h.sync.status().active).toBe(false);
});

it('creates nothing while the World has no cloud layer', () => {
  const h = harness();
  h.run();
  expect(h.created()).toBe(0);
  expect(h.sync.status()).toEqual({ active: false, issue: undefined, feature: undefined });
});

it('publishes every authored field of a layer without a material', () => {
  const h = harness();
  const entity = h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: {
        bottomMeters: 1500,
        thicknessMeters: 3000,
        entryLimitMeters: 90000,
        traceLimitMeters: 60000,
        viewSampleCountScale: 0.5,
        viewMinSamples: 16,
        viewDistanceToMaxSamplesMeters: 1200,
        viewTraceDownsample: 2,
        viewBlueNoise: false,
        skipEmpty: false,
        useDetail: 1,
        multiScatteringOctaves: 1,
        msEccentricity: 0.3,
        enableDistantSkyLightSampling: false,
        shadowMode: 1,
        castCloudShadows: false,
        shadowResolution: 256,
        shadowMapSamples: 48,
        shadowMapSpatialPasses: 3,
        shadowExtentMeters: 50000,
        diagnosticMode: 3,
        initializationRevision: 9,
        windOffsetMeters: new Float32Array([10, 0, -4]),
      },
    })
    .unwrap();
  h.run([0.2, 0.3, 0.4]);
  const layer = h.layers.at(-1);
  expect(layer).toMatchObject({
    medium: 'procedural',
    bottomMeters: 1500,
    thicknessMeters: 3000,
    entryLimitMeters: 90000,
    traceLimitMeters: 60000,
    viewSampleCountScale: 0.5,
    viewMinSamples: 16,
    viewDistanceToMaxSamplesMeters: 1200,
    viewTraceDownsample: 2,
    viewBlueNoise: false,
    skipEmpty: false,
    useDetail: true,
    skyLight: false,
    skyRadiance: [0.2, 0.3, 0.4],
    diagnosticMode: 3,
    historyEpoch: 9,
    windOffsetMeters: [10, 0, -4],
    shadowMap: {
      lighting: true,
      cast: false,
      resolution: 256,
      mapSamples: 48,
      spatialPasses: 3,
      extentMeters: 50000,
    },
  });
  expect(layer?.multipleScattering[2]).toBeCloseTo(0.3, 6);
  expect(layer?.multipleScattering[3]).toBe(1);
  expect(h.enabled.get(CLOUD_KERNEL_FEATURE)).toBe(true);
  // The map is rendered because the layer lights from it, though it casts nothing.
  expect(h.enabled.get(CLOUD_KERNEL_SHADOW_FEATURE)).toBe(true);

  h.world.set(entity, VolumetricCloudLayer, { shadowMode: 0 }).unwrap();
  h.run();
  expect(h.enabled.get(CLOUD_KERNEL_SHADOW_FEATURE)).toBe(false);

  h.world.set(entity, VolumetricCloudLayer, { enabled: false }).unwrap();
  h.run();
  expect(h.layers.at(-1)).toBeUndefined();
  expect(h.enabled.get(CLOUD_KERNEL_FEATURE)).toBe(false);
  expect(h.created()).toBe(1);
});

it('reports a surface shadow the device cannot bind, and still draws the layer', () => {
  const casting = { shadowMode: 1, castCloudShadows: true, surfaceShadowStrength: 1 };
  const without = harness(false);
  const entity = without.world.spawn({ component: VolumetricCloudLayer, data: casting }).unwrap();
  without.run();
  expect(without.sync.status().active).toBe(true);
  expect(without.sync.status().issue).toEqual({ kind: 'surface-shadow-unsupported' });
  // Nothing to report once surfaces are no longer asked to receive it.
  without.world.set(entity, VolumetricCloudLayer, { surfaceShadowStrength: 0 }).unwrap();
  without.run();
  expect(without.sync.status().issue).toBeUndefined();
  without.world
    .set(entity, VolumetricCloudLayer, { surfaceShadowStrength: 1, castCloudShadows: false })
    .unwrap();
  without.run();
  expect(without.sync.status().issue).toBeUndefined();

  const supported = harness();
  supported.world.spawn({ component: VolumetricCloudLayer, data: casting }).unwrap();
  supported.run();
  expect(supported.sync.status().issue).toBeUndefined();
});

it('reports a second layer instead of choosing one', () => {
  const h = harness();
  h.world.spawn({ component: VolumetricCloudLayer, data: {} }).unwrap();
  h.world.spawn({ component: VolumetricCloudLayer, data: {} }).unwrap();
  h.run();
  expect(h.sync.status().issue?.kind).toBe('invalid-layer');
  expect(h.sync.status().active).toBe(false);
  expect(h.created()).toBe(0);
});

it('renders a cooked uniform material as the analytic medium with its sample', () => {
  const h = harness();
  const material = h.assets
    .create(cloudMaterialKind, {
      kind: 'cloud-material',
      version: 1,
      model: 'uniform',
      cookIdentity: 'uniform-cook',
      parameters: {},
      variants: [],
      sample: {
        extinctionPerMeter: 0.003,
        albedo: [0.9, 0.8, 0.7],
        emissivePerMeter: [0, 0.001, 0],
        materialAO: 0.6,
      },
    } satisfies CloudMaterialAsset)
    .unwrap();
  // A cooked layer is lit by the scene's authored sun.
  h.world
    .spawn({
      component: DirectionalLight,
      data: { direction: new Float32Array([-0.3, -0.8, -0.5]), intensity: 3 },
    })
    .unwrap();
  h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: {
        material,
        bottomMeters: 2000,
        viewMinSamples: 8,
        viewDistanceToMaxSamplesMeters: 2400,
        viewTraceDownsample: 2,
      },
    })
    .unwrap();
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  const layer = h.layers.at(-1);
  expect(layer?.medium).toBe('analytic');
  expect(layer).toMatchObject({
    viewMinSamples: 8,
    viewDistanceToMaxSamplesMeters: 2400,
    viewTraceDownsample: 2,
  });
  expect(layer?.bottomMeters).toBe(2000);
  expect(layer?.extinctionPerMeter).toBeCloseTo(0.003, 9);
  expect(layer?.albedo).toEqual([0.9, 0.8, 0.7, 0.6]);
  expect(layer?.emissivePerMeter).toEqual([0, 0.001, 0]);
});

it('publishes a cooked program material as the program medium with its module and parameters', () => {
  const h = harness();
  h.assets.installDecoder(cloudMaterialInstanceKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialInstanceAsset),
    prepare: (value) => ok(value),
  });
  const parameters: Record<string, CloudParameter> = {
    density: { kind: 'scalar', unit: 'm^-1', default: 0.004 },
    tint: { kind: 'vector', default: [0.9, 0.8, 0.7] },
    flip: { kind: 'static', default: false },
  };
  const source =
    'fn evaluateCloudMedium(context: CloudMediumContext, p: CloudParameters) -> CloudMediumSample { return CloudMediumSample(select(p.density, 0.0, flip), p.tint, vec3f(0.0), 1.0); }';
  const variants = [false, true].map((flip) => ({
    staticValues: { flip },
    programIdentity: `flip-${flip}`,
    artifact: 'fixture',
    compilerIdentity: 'fixture',
    programDigest: 'fixture',
    bindings: [],
    renderer: {
      uniformAbiVersion: CLOUD_RENDERER_UNIFORM_ABI_VERSION,
      artifact: 'fixture',
      programDigest: 'fixture',
      bindings: [],
      parameterNames: cloudRendererParameterNames(parameters),
    },
  }));
  const material = h.assets
    .create(cloudMaterialKind, {
      kind: 'cloud-material',
      version: 2,
      model: 'program',
      cookIdentity: 'program-cook',
      parameters,
      variants,
      rendererPrograms: Object.fromEntries(
        variants.map((variant) => [
          variant.programIdentity,
          cloudMediumModule(source, parameters, variant.staticValues),
        ]),
      ),
    } satisfies CloudMaterialAsset)
    .unwrap();
  const instance = h.assets
    .create(cloudMaterialInstanceKind, {
      kind: 'cloud-material-instance',
      version: 1,
      material: 'material-guid',
      parameterIdentity: cloudIdentity(parameters),
      overrides: { density: 0.002, flip: true },
    } satisfies CloudMaterialInstanceAsset)
    .unwrap();
  vi.spyOn(worldRenderResources(h.world), 'sourceForAsset').mockImplementation((handle) =>
    handle === material ? { guid: 'material-guid' } : { guid: 'instance-guid' },
  );
  h.world
    .spawn({
      component: DirectionalLight,
      data: { direction: new Float32Array([-0.3, -0.8, -0.5]), intensity: 3 },
    })
    .unwrap();
  const cloud = h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: {
        material,
        materialInstance: instance as never,
        bottomMeters: 1500,
        diagnosticMode: 2,
        diagnosticPixelX: 7,
        diagnosticPixelY: 9,
      },
    })
    .unwrap();
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  const layer = h.layers.at(-1);
  expect(layer?.medium).toBe('program');
  expect(layer?.bottomMeters).toBe(1500);
  expect(layer).toMatchObject({
    viewMinSamples: 2,
    viewDistanceToMaxSamplesMeters: 15000,
    viewTraceDownsample: 4,
  });
  h.run(undefined, undefined, quality(1));
  expect(h.layers.at(-1)?.viewDistanceToMaxSamplesMeters).toBe(25000);
  expect(h.layers.at(-1)?.program?.parameters).toBe(layer?.program?.parameters);
  h.run(undefined, undefined, quality(0));
  expect(h.sync.status().active).toBe(false);
  h.run(undefined, undefined, quality(3));
  const restored = h.layers.at(-1);
  expect(restored?.viewDistanceToMaxSamplesMeters).toBe(15000);
  // Low quality retires the extraction cache; re-enabling restores identical program data.
  expect(restored?.program?.parameters).not.toBe(layer?.program?.parameters);
  expect(restored?.program?.parameters).toEqual(layer?.program?.parameters);
  // The instance's switch selects the variant; its values are packed by the cook's slot table.
  expect(restored?.program?.identity).toBe('flip-true');
  expect(restored?.program?.wgsl).toContain('const flip = true;');
  expect([...(restored?.program?.parameters ?? [])].map((value) => Math.fround(value))).toEqual(
    [0.002, 0, 0, 0, 0.9, 0.8, 0.7, 0].map((value) => Math.fround(value)),
  );
  // No override: the authored extinction stands, and nothing inside the layer is skipped.
  expect(restored?.extinctionPerMeter).toBe(-1);
  expect(restored?.skipEmpty).toBe(false);
  expect(restored?.diagnosticMode).toBe(2);
  expect(restored?.diagnosticPixel).toEqual([7, 9]);

  // Advancing wind keeps the cooked parameter buffer, but must publish new coordinates.
  h.world
    .set(cloud, VolumetricCloudLayer, { windOffsetMeters: new Float32Array([32, 0, -16]) })
    .unwrap();
  h.run();
  expect(h.layers.at(-1)?.windOffsetMeters).toEqual([32, 0, -16]);
  expect(h.layers.at(-1)?.program?.parameters).toBe(restored?.program?.parameters);

  const changed = {
    viewMinSamples: 12,
    viewDistanceToMaxSamplesMeters: 950,
    viewTraceDownsample: 2,
  };
  h.world.set(cloud, VolumetricCloudLayer, changed).unwrap();
  h.run();
  h.run(undefined, undefined, quality(1));
  expect(h.layers.at(-1)).toMatchObject(changed);
  expect(h.layers.at(-1)?.program?.parameters).toBe(restored?.program?.parameters);

  // The handle stays the same when its loaded instance is replaced.
  h.assets
    .replace(instance, {
      kind: 'cloud-material-instance',
      version: 1,
      material: 'material-guid',
      parameterIdentity: cloudIdentity(parameters),
      overrides: { density: 0.006, flip: false },
    } satisfies CloudMaterialInstanceAsset)
    .unwrap();
  h.run();
  expect(h.layers.at(-1)?.program?.identity).toBe('flip-false');
  expect(h.layers.at(-1)?.program?.parameters[0]).toBeCloseTo(0.006, 8);
});

it('lights clouds from the physical sky and updates the lighting when its optics change', () => {
  const h = harness();
  h.world.spawn({ component: VolumetricCloudLayer, data: { enabled: true } }).unwrap();
  const optics: AtmosphereOptics = {
    planetRadius: 6360000,
    atmosphereHeight: 60000,
    rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
    rayleighScaleHeight: 8000,
    mieScattering: 3.996e-6,
    mieAbsorption: 0.444e-6,
    mieScaleHeight: 1200,
    absorption: [0.65e-6, 1.881e-6, 0.085e-6],
    absorptionPeakHeight: 25000,
    absorptionHalfWidth: 15000,
  };
  h.run([2, 2, 2], optics);
  const layer = h.layers.at(-1);
  expect(layer?.skyRadiance.every((v) => v > 0 && v < 2)).toBe(true);
  expect(layer?.sunIlluminance.every((v) => v > 0 && v < SUN.intensity)).toBe(true);
  h.run([2, 2, 2], optics);
  expect(h.layers.at(-1)?.skyRadiance).toBe(layer?.skyRadiance);
  h.run([2, 2, 2], { ...optics, absorption: [0, 0, 0] });
  expect(h.layers.at(-1)?.skyRadiance[1]).toBeGreaterThan(layer?.skyRadiance[1] ?? Infinity);
  h.run([2, 2, 2]);
  expect(h.layers.at(-1)?.skyRadiance).toEqual([2, 2, 2]);
});

it('tracks program cloud texture dependencies across cache hits, replacements and GUID rebinds', () => {
  const h = harness(true, (_world, handle) => Number(handle) as never);
  const makeTex = (dimension: '2d' | '3d'): TextureAsset => ({
    kind: 'texture',
    shape:
      dimension === '3d'
        ? { viewDimension: '3d', extent: { width: 1, height: 1, depth: 1 } }
        : { viewDimension: '2d', extent: { width: 1, height: 1 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: new Uint8Array(4),
  });
  const texA = h.assets.create(makeTex('3d')).unwrap();
  const texB = h.assets.create(makeTex('3d')).unwrap();
  const parameters: Record<string, CloudParameter> = {
    density: { kind: 'scalar', unit: 'per-meter', default: 0.002 },
    bodyNoise: {
      kind: 'texture',
      dimension: '3d',
      default: 'program-body-guid',
      colorSpace: 'linear',
      mipLevels: 1,
    },
  };
  const source = `@group(0) @binding(0) var bodyNoise: texture_3d<f32>;
@group(0) @binding(1) var cloudSampler: sampler;
fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let s = textureSampleLevel(bodyNoise, cloudSampler, context.positionMeters, 0.0);
  return CloudMediumSample(params.density * s.r, vec3f(1.0), vec3f(0.0), 1.0);
}`;
  const variant = {
    staticValues: {},
    programIdentity: 'program-tex-v1',
    artifact: 'fixture',
    compilerIdentity: 'fixture',
    programDigest: 'fixture',
    bindings: [],
    renderer: {
      abiVersion: CLOUD_RENDERER_UNIFORM_ABI_VERSION,
      parameterNames: cloudRendererParameterNames(parameters),
    },
  };
  const material = h.assets
    .create(cloudMaterialKind, {
      kind: 'cloud-material',
      version: 2,
      model: 'program',
      cookIdentity: 'program-tex-cook',
      parameters,
      variants: [variant],
      rendererPrograms: {
        [variant.programIdentity]: source,
      },
    } satisfies CloudMaterialAsset)
    .unwrap();
  const scope = worldRenderResources(h.world);
  let activeTex: AssetHandle<'texture'> = texA;
  vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
    handle === material ? { guid: 'material-guid' } : undefined,
  );
  vi.spyOn(scope, 'handleForGuid').mockImplementation((guid) =>
    guid === 'program-body-guid' ? activeTex : undefined,
  );
  h.world
    .spawn({
      component: DirectionalLight,
      data: { direction: new Float32Array([-0.3, -0.8, -0.5]), intensity: 3 },
    })
    .unwrap();
  h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: { material, bottomMeters: 1500 },
    })
    .unwrap();

  const readSpy = vi.spyOn(h.assets, 'read');
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  expect(h.layers.at(-1)?.program?.textures).toEqual([
    { name: 'bodyNoise', dimension: '3d', textureId: Number(texA) },
  ]);
  const readsAfterInitial = readSpy.mock.calls.length;

  // Unchanged texture handle and revision reuse the cached extraction without re-reading assets.
  h.run();
  expect(readSpy.mock.calls.length).toBe(readsAfterInitial);

  // In-place replacement to a mismatched dimension invalidates the cache and fails validation.
  h.assets.replace(texA, makeTex('2d')).unwrap();
  h.run();
  expect(h.sync.status().issue?.kind).toBe('invalid-layer');

  // Restoring a valid 3D asset recovers and re-caches cleanly.
  h.assets.replace(texA, makeTex('3d')).unwrap();
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  expect(h.layers.at(-1)?.program?.textures?.[0]?.textureId).toBe(Number(texA));

  // Rebinding the GUID to a new handle invalidates the cache and publishes the new handle.
  activeTex = texB;
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  expect(h.layers.at(-1)?.program?.textures?.[0]?.textureId).toBe(Number(texB));
});

it('enables the cloud shadow feature when the backend requires a shadow pass for WebGL2 self-shadowing', () => {
  let requireShadow = true;
  const h = harness(
    false,
    () => undefined,
    () => requireShadow,
  );
  h.world
    .spawn({
      component: VolumetricCloudLayer,
      data: {
        selfShadow: true,
        shadowMode: 0,
        castCloudShadows: false,
      },
    })
    .unwrap();

  h.run();
  expect(h.layers.at(-1)?.shadowMap?.lighting).toBe(false);
  expect(h.layers.at(-1)?.shadowMap?.cast).toBe(false);
  expect(h.enabled.get(CLOUD_KERNEL_SHADOW_FEATURE)).toBe(true);

  requireShadow = false;
  h.run();
  expect(h.enabled.get(CLOUD_KERNEL_SHADOW_FEATURE)).toBe(false);
});
