import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import {
  AssetError,
  type AssetHandle,
  type MaterialChildAsset,
  MaterialLightFunctionContractError,
  type MaterialRootAsset,
  type MeshAsset,
  ok,
} from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import { describe, expect, it, vi } from 'vitest';
import { publishRuntimeAssets } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import {
  Camera,
  DirectionalLight,
  LightFunction,
  MeshFilter,
  MeshRenderer,
  SpotLight,
} from '../components';
import { extractWorldEnvironment } from '../extract/world-environment';
import {
  describeMaterial,
  type LightFunctionMaterialOptions,
  type MaterialDomainMismatchDetail,
  MaterialDomainMismatchError,
  Materials,
} from '../index';
import { EcsAssetSync } from '../kernel/ecs-asset-sync';
import { createWorldInternalView, type MaterialSnapshotContexts } from '../render-system-extract';
import { extractSource } from '../render-system-extract-tail';

const ROOT_LF_GUID = '019d0000-0000-7000-8000-000000000201';
const CHILD_LF_GUID = '019d0000-0000-7000-8000-000000000202';
const INVALID_LF_NO_DOMAIN_GUID = '019d0000-0000-7000-8000-000000000203';

function createTestWorld() {
  const assets = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  const world = new World({ assets });
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  world.components.register(Camera).unwrap();
  world.components.register(MeshFilter).unwrap();
  world.components.register(MeshRenderer).unwrap();
  world.components.register(DirectionalLight).unwrap();
  world.components.register(SpotLight).unwrap();
  world.components.register(LightFunction).unwrap();
  return { world, assets };
}

function createTwoSubmeshMesh(defaultMaterial: AssetHandle<'material'>): MeshAsset {
  const base = createBoxGeometry(1, 1, 1).unwrap();
  const totalIndices = base.indices?.length ?? 0;
  const halfIndices = Math.floor(totalIndices / 2);
  const template = base.submeshes[0];
  const vertexCount = template?.vertexCount ?? 0;
  const topology = template?.topology ?? 'triangle-list';
  return {
    ...base,
    materialSlots: [
      { slotName: 'slot-0', defaultMaterial },
      { slotName: 'slot-1', defaultMaterial },
    ],
    submeshes: [
      { indexOffset: 0, indexCount: halfIndices, vertexCount, topology, materialSlot: 0 },
      {
        indexOffset: halfIndices,
        indexCount: totalIndices - halfIndices,
        vertexCount,
        topology,
        materialSlot: 1,
      },
    ],
  };
}

function createLegacyUnclassifiedMaterial(): MaterialRootAsset {
  return {
    kind: 'material',
    passes: [{ name: 'forward', program: { module: 'forgeax_material::unlit' } }],
  };
}

function captureRoutedErrors<T>(run: () => T): { readonly result: T; readonly errors: unknown[] } {
  const errors: unknown[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args[1]);
  });
  try {
    return { result: run(), errors };
  } finally {
    spy.mockRestore();
  }
}

describe('Materials.lightFunction factory and describeMaterial', () => {
  it('creates a valid light-function root material and reports its domain via describeMaterial', () => {
    const options: LightFunctionMaterialOptions = {
      module: 'demo::lf_caustics',
      parameters: [{ name: 'speed', type: 'f32', default: 1.0 }],
      values: { speed: 2.5 },
      colorSpace: 'linear',
    };
    const material = Materials.lightFunction(options);

    expect(material).toEqual({
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_caustics' },
      parameters: [{ name: 'speed', type: 'f32', default: 1.0 }],
      values: { speed: 2.5 },
      colorSpace: 'linear',
    });
    expect(describeMaterial(material)).toBe('light-function');
  });

  it('rejects empty or whitespace-only modules at the factory', () => {
    expect(() => Materials.lightFunction({ module: '' })).toThrow(
      MaterialLightFunctionContractError,
    );
    expect(() => Materials.lightFunction({ module: '   ' })).toThrow(
      MaterialLightFunctionContractError,
    );
  });
});

describe('MeshRenderer material domain gating', () => {
  it('does not upload a Light Function asset to the RenderKernel mesh material table', () => {
    const { world, assets } = createTestWorld();
    const handle = assets.create(Materials.lightFunction({ module: 'demo::lf_kernel' })).unwrap();
    const ensureMaterial = vi.fn();
    const sync = new EcsAssetSync({ ensureMaterial } as unknown as KernelSceneSource);

    sync.ensureMaterial(world, handle);
    expect(sync.isLightFunctionMaterial(Number(handle))).toBe(true);
    expect(ensureMaterial).not.toHaveBeenCalled();
  });
  it('admits surface-domain and legacy unclassified materials on MeshRenderer', () => {
    const { world, assets } = createTestWorld();
    const surfaceHandle = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const legacyHandle = assets.create(createLegacyUnclassifiedMaterial()).unwrap();
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();

    world.spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      { component: GlobalTransform, data: {} },
      { component: Camera, data: {} },
    );
    world.spawn(
      { component: Transform, data: { pos: [-1, 0, 0] } },
      { component: GlobalTransform, data: {} },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [surfaceHandle] } },
    );
    world.spawn(
      { component: Transform, data: { pos: [1, 0, 0] } },
      { component: GlobalTransform, data: {} },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [legacyHandle] } },
    );
    propagateTransforms(world).unwrap();

    const { result: frame, errors } = captureRoutedErrors(() =>
      extractSource(world, assets, undefined, { cull: 'none' }),
    );
    expect(errors.filter((error) => error instanceof MaterialDomainMismatchError)).toEqual([]);
    expect(frame.renderables).toHaveLength(2);
    expect(frame.dispatch.length).toBeGreaterThanOrEqual(2);
  });

  it.each([
    {
      domain: 'light-function' as const,
      create: () => Materials.lightFunction({ module: 'demo::lf_gobo' }),
    },
    {
      domain: 'decal' as const,
      create: () => Materials.decal({ baseColor: [1, 0, 0, 1] }),
    },
    {
      domain: 'post-process' as const,
      create: () => Materials.postProcess({ module: 'demo::pp_grade' }),
    },
  ])('rejects $domain material on primary MeshRenderer slot without caching it', ({
    domain,
    create,
  }) => {
    const { world, assets } = createTestWorld();
    const badHandle = assets.create(create()).unwrap();
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [badHandle] } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();

    const contexts: MaterialSnapshotContexts = new Map();
    for (const pass of [1, 2]) {
      const { result: frame, errors } = captureRoutedErrors(() =>
        extractSource(world, assets, contexts, { cull: 'none' }),
      );
      expect(frame.renderables, `frame ${pass}: renderables skipped`).toHaveLength(0);
      expect(frame.dispatch, `frame ${pass}: dispatch skipped`).toHaveLength(0);

      const mismatch = errors.find(
        (error): error is MaterialDomainMismatchError =>
          error instanceof MaterialDomainMismatchError,
      );
      expect(mismatch, `frame ${pass}: MaterialDomainMismatchError routed`).toBeDefined();
      const detail: MaterialDomainMismatchDetail | undefined = mismatch?.detail;
      expect(mismatch?.code).toBe('material-domain-mismatch');
      expect(detail).toEqual({
        entity,
        materialHandle: Number(badHandle),
        consumer: 'MeshRenderer',
        expectedDomains: ['surface'],
        actualDomain: domain,
      });
    }
  });

  it.each([
    {
      domain: 'light-function' as const,
      create: () => Materials.lightFunction({ module: 'demo::lf_submesh' }),
    },
    {
      domain: 'decal' as const,
      create: () => Materials.decal({ roughness: 0.2 }),
    },
    {
      domain: 'post-process' as const,
      create: () => Materials.postProcess({ module: 'demo::pp_submesh' }),
    },
  ])('rejects $domain material on submesh slot (>= 1), skips entire entity, and never caches invalid slot', ({
    domain,
    create,
  }) => {
    const { world, assets } = createTestWorld();
    const validHandle = assets
      .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] }))
      .unwrap();
    const badSubmeshHandle = assets.create(create()).unwrap();
    const twoSubmeshHandle = assets.create(createTwoSubmeshMesh(validHandle)).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform, data: {} },
        { component: MeshFilter, data: { assetHandle: twoSubmeshHandle } },
        { component: MeshRenderer, data: { materials: [validHandle, badSubmeshHandle] } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();

    const contexts: MaterialSnapshotContexts = new Map();
    for (const pass of [1, 2]) {
      const { result: frame, errors } = captureRoutedErrors(() =>
        extractSource(world, assets, contexts, { cull: 'none' }),
      );
      expect(frame.renderables, `frame ${pass}: entity skipped`).toHaveLength(0);
      expect(frame.dispatch, `frame ${pass}: primary and submesh dispatch cleared`).toHaveLength(0);

      const mismatch = errors.find(
        (error): error is MaterialDomainMismatchError =>
          error instanceof MaterialDomainMismatchError,
      );
      expect(mismatch, `frame ${pass}: MaterialDomainMismatchError routed`).toBeDefined();
      expect(mismatch?.detail).toEqual({
        entity,
        materialHandle: Number(badSubmeshHandle),
        consumer: 'MeshRenderer',
        expectedDomains: ['surface'],
        actualDomain: domain,
      });
    }
  });
});

describe('LightFunction extract domain gating', () => {
  it('admits root and child light-function materials and rejects decoder payloads missing domain', async () => {
    const { world, assets } = createTestWorld();
    const rootLf = Materials.lightFunction({
      module: 'demo::lf_root',
      parameters: [{ name: 'intensity', type: 'f32', default: 1.0 }],
      values: { intensity: 1.0 },
    });
    const childLf: MaterialChildAsset = {
      kind: 'material',
      parent: ROOT_LF_GUID,
      values: { intensity: 0.5 },
    };
    const invalidNoDomain = {
      kind: 'material',
      lightFunction: { module: 'demo::lf_missing_domain' },
    } as unknown as MaterialRootAsset;

    publishRuntimeAssets(assets, [
      { guid: ROOT_LF_GUID, asset: rootLf },
      { guid: CHILD_LF_GUID, asset: childLf, refs: [ROOT_LF_GUID] },
      { guid: INVALID_LF_NO_DOMAIN_GUID, asset: invalidNoDomain },
    ]);

    const rootHandle = (await assets.load(ROOT_LF_GUID, 'material')).unwrap();
    const childHandle = (await assets.load(CHILD_LF_GUID, 'material')).unwrap();
    const rejectedLoad = await assets.load(INVALID_LF_NO_DOMAIN_GUID, 'material');
    expect(rejectedLoad.ok).toBe(false);

    world.spawn(
      { component: DirectionalLight, data: { direction: [0, -1, 0], intensity: 2 } },
      { component: LightFunction, data: { material: rootHandle, scale: [8, 8, 8] } },
    );
    world.spawn(
      { component: Transform, data: { pos: [0, 3, 0] } },
      { component: GlobalTransform, data: {} },
      { component: SpotLight, data: { direction: [0, -1, 0] } },
      { component: LightFunction, data: { material: childHandle, scale: [4, 4, 4] } },
    );
    propagateTransforms(world).unwrap();

    const errors: unknown[] = [];
    const internal = createWorldInternalView(world);
    const extracted = extractWorldEnvironment(
      world,
      { assets },
      {
        ...internal,
        _routeError(error, ctx) {
          errors.push(error);
          internal._routeError(error, ctx);
        },
      },
      undefined,
    );

    expect(errors).toEqual([]);
    expect(extracted.lights.directional?.lightFunction?.materialHandle).toBe(Number(rootHandle));
    expect(extracted.lights.spot[0]?.lightFunction?.materialHandle).toBe(Number(childHandle));
  });

  it.each([
    {
      label: 'surface',
      expectedActualDomain: 'surface',
      create: () => Materials.standard({ baseColor: [1, 1, 1, 1] }),
    },
    {
      label: 'unclassified (undefined domain)',
      expectedActualDomain: 'surface',
      create: () => createLegacyUnclassifiedMaterial(),
    },
    {
      label: 'decal',
      expectedActualDomain: 'decal',
      create: () => Materials.decal({ roughness: 0.1 }),
    },
    {
      label: 'post-process',
      expectedActualDomain: 'post-process',
      create: () => Materials.postProcess({ module: 'demo::pp_filter' }),
    },
  ])('rejects $label material on LightFunction with MaterialDomainMismatchError and skips modulation', ({
    expectedActualDomain,
    create,
  }) => {
    const { world, assets } = createTestWorld();
    const badHandle = assets.create(create()).unwrap();
    const lightEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 4, 0] } },
        { component: GlobalTransform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
        { component: LightFunction, data: { material: badHandle } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();

    const errors: unknown[] = [];
    const internal = createWorldInternalView(world);
    const extracted = extractWorldEnvironment(
      world,
      { assets },
      {
        ...internal,
        _routeError(error) {
          errors.push(error);
        },
      },
      undefined,
    );

    expect(extracted.lights.spot[0]?.lightFunction).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(MaterialDomainMismatchError);
    const mismatch = errors[0] as MaterialDomainMismatchError;
    expect(mismatch.code).toBe('material-domain-mismatch');
    expect(mismatch.detail).toEqual({
      entity: lightEntity,
      materialHandle: Number(badHandle),
      consumer: 'LightFunction',
      expectedDomains: ['light-function'],
      actualDomain: expectedActualDomain,
    });
  });

  it('preserves asset-not-registered for non-material handles and AssetError for missing handles', () => {
    const { world, assets } = createTestWorld();
    const boxMesh = createBoxGeometry(1, 1, 1).unwrap();
    const handleA = assets.create(Materials.lightFunction({ module: 'demo::lf_a' })).unwrap();
    const handleB = assets.create(Materials.lightFunction({ module: 'demo::lf_b' })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 4, 0] } },
        { component: GlobalTransform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
        { component: LightFunction, data: { material: handleA } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [2, 4, 0] } },
        { component: GlobalTransform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
        { component: LightFunction, data: { material: handleB } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();

    const records = runtimeAssets(world.assets);
    const originalResolve = records.resolveAsset.bind(records);
    const resolveSpy = vi.spyOn(records, 'resolveAsset').mockImplementation((handle) => {
      if (handle === Number(handleA)) return ok(boxMesh) as never;
      if (handle === Number(handleB)) return originalResolve(999999);
      return originalResolve(handle);
    });

    const errors: unknown[] = [];
    const internal = createWorldInternalView(world);
    try {
      const extracted = extractWorldEnvironment(
        world,
        { assets },
        {
          ...internal,
          _routeError(error) {
            errors.push(error);
          },
        },
        undefined,
      );

      expect(extracted.lights.spot[0]?.lightFunction).toBeUndefined();
      expect(extracted.lights.spot[1]?.lightFunction).toBeUndefined();
      expect(errors).toHaveLength(2);
      expect(errors[0]).toBeInstanceOf(RhiError);
      expect((errors[0] as RhiError).code).toBe('asset-not-registered');
      expect(errors[1]).toBeInstanceOf(AssetError);
      expect(errors[1]).not.toBeInstanceOf(MaterialDomainMismatchError);
    } finally {
      resolveSpy.mockRestore();
    }
  });
});
