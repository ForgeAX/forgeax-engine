import { AssetRegistry, gpuTextureContribution } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  AssetError,
  err,
  type GpuTextureAsset,
  ok,
  type TextureAsset,
} from '@forgeax/engine-types';
import { afterEach, expect, it, vi } from 'vitest';
import { DirectionalLight } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { worldRenderResources } from '../../resource-scope';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { cloudIdentity } from '../authoring/identity';
import {
  CLOUD_REFERENCE_TEXTURE_ROLES,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
} from '../contracts';
import { extractStandardCloudLayer } from '../extract';

afterEach(() => vi.restoreAllMocks());

const textureGuid = (index: number) => `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;

function fixture(
  overrides: CloudMaterialInstanceAsset['overrides'] = {},
  component: Record<string, number> = {},
  instanceChanges: Partial<CloudMaterialInstanceAsset> = {},
  onlyDetailOff = false,
  reverseParameters = false,
) {
  const assets = new AssetRegistry();
  // Extraction consumes prepared assets; decoder validation has its own tests.
  assets.installDecoder(cloudMaterialKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
    prepare: (value) => ok(value),
  });
  assets.installDecoder(cloudMaterialInstanceKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialInstanceAsset),
    prepare: (value) => ok(value),
  });
  const authoredParameters: Record<string, CloudParameter> = {
    useDetail: { kind: 'static', default: false },
    albedo: { kind: 'vector', default: [1, 1, 1, 1] },
    ...Object.fromEntries(
      Object.entries({
        layoutScaleMeters: 1000,
        coverageBias: 0,
        extinctionPerMeter: 0.002,
        layoutWeight: 1,
        maskWeight: 1,
        profileWeight: 1,
        bodyWeight: 1,
        erosionWeight: 1,
      }).map(([name, value]) => [name, { kind: 'scalar', unit: 'unitless', default: value }]),
    ),
    ...Object.fromEntries(
      CLOUD_REFERENCE_TEXTURE_ROLES.map(([role, dimension], index) => [
        role,
        {
          kind: 'texture',
          dimension,
          default: textureGuid(index),
          colorSpace: 'linear',
          mipLevels: 1,
        },
      ]),
    ),
  };
  const parameters = reverseParameters
    ? Object.fromEntries(Object.entries(authoredParameters).reverse())
    : authoredParameters;
  const material: CloudMaterialAsset = {
    kind: 'cloud-material',
    version: 1,
    model: 'program',
    cookIdentity: 'sampled-cook',
    densityKernelIdentity: 'a'.repeat(64),
    parameters,
    variants: (onlyDetailOff ? [false] : [false, true]).map((useDetail) => ({
      staticValues: { useDetail },
      programIdentity: `detail-${useDetail}`,
      artifact: 'fixture',
      compilerIdentity: 'fixture',
      programDigest: 'fixture',
      bindings: [],
    })),
  };
  const materialHandle = assets.create(cloudMaterialKind, material).unwrap();
  const instance = assets
    .create(cloudMaterialInstanceKind, {
      kind: 'cloud-material-instance',
      version: 1,
      material: 'material-guid',
      parameterIdentity: cloudIdentity(parameters),
      overrides,
      ...instanceChanges,
    } satisfies CloudMaterialInstanceAsset)
    .unwrap();
  const world = new World({ assets });
  world
    .spawn({ component: DirectionalLight, data: { direction: new Float32Array([0, -1, 0]) } })
    .unwrap();
  world
    .spawn({
      component: VolumetricCloudLayer,
      data: { material: materialHandle, materialInstance: instance as never, ...component },
    })
    .unwrap();
  const scope = worldRenderResources(world);
  vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
    handle === materialHandle ? { guid: 'material-guid' } : { guid: 'instance-guid' },
  );
  const textures = new Map(
    [...CLOUD_REFERENCE_TEXTURE_ROLES, ['replacement', '2d'] as const].map(
      ([_role, dimension], index) => {
        const texture: TextureAsset = {
          kind: 'texture',
          shape:
            dimension === '3d'
              ? { viewDimension: '3d', extent: { width: 1, height: 1, depth: 1 } }
              : { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array(4),
        };
        return [textureGuid(index), assets.create(texture).unwrap()] as const;
      },
    ),
  );
  vi.spyOn(scope, 'handleForGuid').mockImplementation((guid) => textures.get(guid));
  return { assets, scope, instance, extract: () => extractStandardCloudLayer(world) };
}

it('extracts instance scalar, vector, texture and static values from the selected publication', () => {
  const f = fixture({
    layoutScaleMeters: 2500,
    coverageBias: 0.25,
    extinctionPerMeter: 0.004,
    layoutWeight: 0.25,
    albedo: [0.2, 0.3, 0.4, 1],
    layoutPattern: textureGuid(4),
    useDetail: true,
  });
  try {
    const layer = f.extract().unwrap();
    expect(layer).toMatchObject({
      status: 'sampled',
      layoutScaleMeters: 2500,
      coverageBias: 0.25,
      extinctionPerMeter: 0.004,
      weights: [0.25, 1, 1, 1, 1],
      albedo: [0.2, 0.3, 0.4, 1],
      useDetail: true,
      programIdentity: 'detail-true',
      textures: expect.arrayContaining([
        expect.objectContaining({ role: 'layoutPattern', guid: textureGuid(4), revision: 7 }),
      ]),
    });
  } finally {
    f.assets.dispose();
  }
});

it('applies component overrides before resolving the selected static variant', () => {
  const f = fixture(
    { useDetail: true, coverageBias: 0.2, extinctionPerMeter: 0.004, layoutWeight: 0.25 },
    {
      requestRevision: 7,
      useDetail: 0,
      coverageBias: 0.5,
      extinctionOverridePerMeter: 0.01,
      layoutWeight: 0.75,
      viewSampleCountScale: 2,
      bottomMeters: 0,
      viewMinSamples: 24,
      viewDistanceToMaxSamplesMeters: 2800,
      viewTraceDownsample: 2,
      shadowMode: 1,
    },
    {},
    true,
  );
  try {
    const layer = f.extract().unwrap();
    if (layer?.status !== 'sampled') throw new Error('Expected sampled cloud');
    expect(layer).toMatchObject({
      status: 'sampled',
      useDetail: false,
      programIdentity: 'detail-false',
      bottomMeters: 0,
      viewMinSamples: 24,
      viewDistanceToMaxSamplesMeters: 2800,
      viewTraceDownsample: 2,
      coverageBias: 0.5,
      extinctionPerMeter: expect.closeTo(0.01),
      weights: [0.75, 1, 1, 1, 1],
    });
    expect(layer.shadowMap).toBeUndefined();
    expect(layer.shadowSettings?.mode).toBe(1);
  } finally {
    f.assets.dispose();
  }
});

it('publishes texture roles in canonical binding order even when authored parameters are reversed', () => {
  const f = fixture({ layoutPattern: textureGuid(4) }, {}, {}, false, true);
  try {
    const layer = f.extract().unwrap();
    if (layer?.status !== 'sampled') throw new Error('Expected sampled cloud');
    expect(layer.textures.map(({ role, dimension }) => [role, dimension])).toEqual(
      CLOUD_REFERENCE_TEXTURE_ROLES,
    );
    expect(layer.textures[0]?.guid).toBe(textureGuid(4));
  } finally {
    f.assets.dispose();
  }
});

it.each([
  { material: 'other-material' },
  { parameterIdentity: 'other-interface' },
])('rejects an instance with a different parent identity: %j', (changes) => {
  const f = fixture({}, {}, changes);
  try {
    expect(f.extract().ok).toBe(false);
  } finally {
    f.assets.dispose();
  }
});

it('rejects an unresolved instance texture instead of falling back to its material default', () => {
  const f = fixture({ layoutPattern: textureGuid(99) });
  try {
    expect(f.extract().ok).toBe(false);
  } finally {
    f.assets.dispose();
  }
});

it('rejects an instance whose selected static variant is absent', () => {
  const f = fixture({ useDetail: true }, {}, {}, true);
  try {
    expect(f.extract().ok).toBe(false);
  } finally {
    f.assets.dispose();
  }
});

it('fails closed when the bound instance has not finished loading', () => {
  const f = fixture();
  const read = f.assets.read.bind(f.assets);
  vi.spyOn(f.assets, 'read').mockImplementation((handle) =>
    handle === f.instance
      ? err(
          new AssetError({
            code: 'asset-not-ready',
            expected: 'a prepared instance',
            hint: 'wait for the fixture publication',
          }),
        )
      : read(handle),
  );
  try {
    expect(f.extract()).toMatchObject({
      ok: false,
      error: { detail: { field: 'materialInstance' } },
    });
  } finally {
    f.assets.dispose();
  }
});

it('accepts GpuTextureAsset and mixed TextureAsset + GpuTextureAsset bindings', () => {
  const f = fixture();
  try {
    f.assets.installDecoder(gpuTextureContribution.kind, {
      decode: async ({ envelope }) => ok(envelope.payload as GpuTextureAsset),
      prepare: (value) => ok(value),
    });
    const gpu2dGuid = textureGuid(50);
    const gpu3dGuid = textureGuid(51);
    const gpu2dHandle = f.assets
      .create(gpuTextureContribution.kind, {
        kind: 'gpu-texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        source: { kind: 'generated', generator: textureGuid(90), output: 'layout' },
      })
      .unwrap();
    const gpu3dHandle = f.assets
      .create(gpuTextureContribution.kind, {
        kind: 'gpu-texture',
        shape: { viewDimension: '3d', extent: { width: 2, height: 2, depth: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        source: { kind: 'generated', generator: textureGuid(90), output: 'body' },
      })
      .unwrap();
    const prevLookup = vi.mocked(f.scope.handleForGuid).getMockImplementation();
    vi.spyOn(f.scope, 'handleForGuid').mockImplementation((guid) => {
      if (guid === textureGuid(0)) return gpu2dHandle;
      if (guid === textureGuid(3)) return gpu3dHandle;
      if (guid === gpu2dGuid) return gpu2dHandle;
      if (guid === gpu3dGuid) return gpu3dHandle;
      return prevLookup?.(guid);
    });
    const layer = f.extract().unwrap();
    if (layer?.status !== 'sampled') throw new Error('Expected sampled cloud');
    expect(layer.textures).toHaveLength(CLOUD_REFERENCE_TEXTURE_ROLES.length);
    expect(layer.textures[0]).toMatchObject({
      role: 'layoutPattern',
      handle: gpu2dHandle,
      dimension: '2d',
    });
    expect(layer.textures[3]).toMatchObject({
      role: 'bodyNoise',
      handle: gpu3dHandle,
      dimension: '3d',
    });
    // Remaining roles continue to use ordinary TextureAsset handles in the same layer.
    expect(layer.textures[1]?.handle).not.toBe(gpu2dHandle);
  } finally {
    f.assets.dispose();
  }
});

it('fails closed when the selected texture publication has no ready revision', () => {
  const f = fixture({ layoutPattern: textureGuid(4) });
  const revision = f.scope.assetRevision.bind(f.scope);
  const selected = f.scope.handleForGuid(textureGuid(4));
  vi.spyOn(f.scope, 'assetRevision').mockImplementation((handle) =>
    handle === selected ? undefined : revision(handle),
  );
  try {
    expect(f.extract()).toMatchObject({
      ok: false,
      error: { detail: { field: 'layoutPattern' } },
    });
  } finally {
    f.assets.dispose();
  }
});

it.each([
  [{ multiScatteringOctaves: 3 }, 'multiScatteringOctaves'],
  [{ phaseG: 1 }, 'phaseG'],
  [{ phaseBlend: 1.5 }, 'phaseBlend'],
  [{ shadowSamples: 0 }, 'shadowSamples'],
  [{ bottomMeters: -1 }, 'bottomMeters'],
  [{ viewMinSamples: 0 }, 'viewMinSamples'],
  [{ viewMinSamples: 769 }, 'viewMinSamples'],
  [{ viewDistanceToMaxSamplesMeters: -1 }, 'viewDistanceToMaxSamplesMeters'],
  [{ viewTraceDownsample: 3 }, 'viewTraceDownsample'],
  [{ shadowDistanceMeters: -1 }, 'shadowDistanceMeters'],
  [{ atmosphereTransmittanceMode: 2 }, 'atmosphereTransmittanceMode'],
])('reports the exact failing cloud field for %j', (component, expectedField) => {
  const f = fixture({}, component);
  try {
    expect(f.extract()).toMatchObject({
      ok: false,
      error: { detail: { field: expectedField } },
    });
  } finally {
    f.assets.dispose();
  }
});
