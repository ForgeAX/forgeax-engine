import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { type KernelRenderFeature, ok } from '@forgeax/engine-render-kernel';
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
import { DirectionalLight } from '../../components/directional-light';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { worldRenderResources } from '../../publication/resource-scope';
import { type CloudSyncHostAdapter, EcsCloudSync } from '../ecs-cloud-sync';

afterEach(() => vi.restoreAllMocks());

const SUN = { towardSun: [0.3, 0.8, 0.5], color: [1, 1, 1], intensity: 3 } as const;

function harness() {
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
    resolveCloudTexture: () => undefined,
  };
  const sync = new EcsCloudSync();
  return {
    assets,
    world,
    layers,
    enabled,
    sync,
    created: () => created,
    run: (sky?: readonly [number, number, number]) => sync.sync(world, host, SUN, sky),
  };
}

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
    .spawn({ component: VolumetricCloudLayer, data: { material, bottomMeters: 2000 } })
    .unwrap();
  h.run();
  expect(h.sync.status().issue).toBeUndefined();
  const layer = h.layers.at(-1);
  expect(layer?.medium).toBe('analytic');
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
  h.world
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
  // The instance's switch selects the variant; its values are packed by the cook's slot table.
  expect(layer?.program?.identity).toBe('flip-true');
  expect(layer?.program?.wgsl).toContain('const flip = true;');
  expect([...(layer?.program?.parameters ?? [])].map((value) => Math.fround(value))).toEqual(
    [0.002, 0, 0, 0, 0.9, 0.8, 0.7, 0].map((value) => Math.fround(value)),
  );
  // No override: the authored extinction stands, and nothing inside the layer is skipped.
  expect(layer?.extinctionPerMeter).toBe(-1);
  expect(layer?.skipEmpty).toBe(false);
  expect(layer?.diagnosticMode).toBe(2);
  expect(layer?.diagnosticPixel).toEqual([7, 9]);
});
