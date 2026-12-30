import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetRegistry, createMaterialLoader } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { validateCookedMaterialRecord } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  entityNumFromRowId,
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  type KernelStandardRenderObjectInput,
  ok as kernelOk,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { UNIFORM_PBR_FLAGS_ALL } from '@forgeax/engine-shader/kernel-frame';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prepareRuntimeAssetPublication } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import {
  buildKernelUniformCustomSurfaceWgsl,
  buildUniformCustomSurfaceBindGroupLayouts,
  resolveEffectiveCustomSurfaceVariantFlags,
} from '../../../render-kernel/src/pipeline/standard-fallback-custom-surface';
import { installDefaultAssetDecoders } from '../../../runtime/src/asset-contributions';
import {
  applyReceivedScene,
  createReceivedAssetTable,
  createReceivedCameraTargets,
  createReceivedReplica,
  decodeRenderPublication,
  encodeRenderPublication,
} from '../../../runtime/src/publication';
import { createRenderPublisher } from '../../../runtime/src/publication/record';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Visibility,
  VisibilityStateValue,
} from '../index';
import { EcsSceneSource } from '../kernel/index';

const WEBGPU_ONLY_GUID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const PORTABLE_GUID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const TEXTURED_PORTABLE_GUID = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f';

const GRASS_WGSL = `#define_import_path material_repro::grass
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.02, 0.5, 0.05), input.vertexNormalWS, 0.0, 0.8, vec3<f32>(0.02, 0.6, 0.05), 1.0, 1.0, 0.0, 0.0);
}
`;

const TEXTURED_GRASS_WGSL = `#define_import_path material_repro::textured_grass
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
#import forgeax_material::parameters::{material, albedoMap, albedoMap_sampler}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let c = textureSample(albedoMap, albedoMap_sampler, input.uv0);
  return SurfaceData(c.rgb * material.tint.rgb, input.vertexNormalWS, 0.0, 0.7, vec3<f32>(0.01, 0.4, 0.03), 1.0, 1.0, 0.0, 0.0);
}
`;

const WEBGL2_CAPS = {
  backendKind: 'wgpu-webgl2' as const,
  compute: false,
  storageBuffer: false,
};

interface CookedFixtureBytes {
  readonly guid: string;
  readonly entry: Parameters<typeof prepareRuntimeAssetPublication>[0][number];
}

let cookedWebgpuOnly!: CookedFixtureBytes;
let cookedPortable!: CookedFixtureBytes;
let cookedTexturedPortable!: CookedFixtureBytes;
let installSharedCookedCatalog!: (assets: AssetRegistry) => void;
const configuredRegistries = new WeakSet<AssetRegistry>();
let cookTempDir = '';

async function cookMaterialVariant(
  dir: string,
  guid: string,
  fileName: string,
  wgsl: string,
  source: MaterialAsset,
  profile?: 'webgpu-storage',
): Promise<CookedFixtureBytes> {
  const sourcePath = join(dir, fileName);
  await writeFile(sourcePath, wgsl);
  const cooker = createMaterialPackCooker([dir], profile === undefined ? undefined : { profile });
  const draft = await cooker.cook({ guid, source, sourcePath });
  const record = validateCookedMaterialRecord(
    (draft.payload as { readonly cooked: unknown }).cooked,
  ).unwrap();
  const ready = await createMaterialLoader({
    loadPublication: async () => ({
      guid,
      record,
      artifacts: Object.fromEntries(
        record.programs.map(({ artifact }) => [
          artifact.path,
          { mediaType: artifact.mediaType, bytes: artifact.bytes },
        ]),
      ),
    }),
    loadReference: async () => true,
  }).load({ guid, specializationKey: record.specializationKey ?? '' });
  if (ready.status !== 'Ready') throw new Error(`Failed loading fixture ${guid}`);
  const refs = [
    ...ready.record.refs.parent,
    ...ready.record.refs.textures,
    ...ready.record.refs.samplers,
    ...ready.record.refs.modules,
  ].filter((reference) => AssetGuid.parse(reference).ok);
  return {
    guid,
    entry: {
      guid,
      refs,
      asset: {
        kind: 'material',
        ...ready.record.resolved,
        passes: ready.record.resolved.passes as import('@forgeax/engine-types').MaterialPassList,
        cooked: ready.record,
      } as MaterialAsset,
    },
  };
}

async function admitCookedMaterial(
  assets: AssetRegistry,
  fixture: CookedFixtureBytes,
): Promise<AssetHandle<'material'>> {
  if (!configuredRegistries.has(assets)) {
    installSharedCookedCatalog(assets);
    configuredRegistries.add(assets);
  }
  return (await assets.load(fixture.guid, 'material')).unwrap();
}

function createTwoSubmeshBox(): MeshAsset {
  const single = createBoxGeometry(1, 1, 1).unwrap();
  const baseSub = single.submeshes[0];
  if (baseSub === undefined) throw new Error('Missing base submesh');
  const halfIndices = Math.floor((single.indices?.count ?? 36) / 2);
  return {
    ...single,
    submeshes: [
      {
        ...baseSub,
        indexOffset: 0,
        indexCount: halfIndices,
        materialSlot: 0,
      },
      {
        ...baseSub,
        indexOffset: halfIndices,
        indexCount: halfIndices,
        materialSlot: 1,
      },
    ],
    materialSlots: [{ slotName: 'Slot0' }, { slotName: 'Slot1' }],
  };
}

function createMockWebgl2KernelSource() {
  const materials = new Map<string, KernelStandardMaterialInput>();
  const objects = new Map<number, KernelStandardRenderObjectInput>();
  const customShaders = new Map<
    string,
    {
      readonly code: string;
      readonly options?: import('@forgeax/engine-render-kernel').KernelStandardCustomShaderOptions;
    }
  >();
  const source: KernelSceneSource = {
    namespace: 'test',
    supportsScene4Bgl: false,
    supportsSplitVertexStreams: true,
    scopeKey: (key) => `test:${String(key)}`,
    registerCustomShader: vi.fn((key, code, options) => {
      customShaders.set(String(key), { code, options });
      return kernelOk(1 as never);
    }),
    unregisterCustomShader: vi.fn(() => kernelOk(undefined)),
    ensureMesh: vi.fn(() => kernelOk(1 as never)),
    removeMesh: vi.fn(() => kernelOk(undefined)),
    ensureTexture: vi.fn(() => kernelOk(1 as never)),
    updateTexture: vi.fn(() => kernelOk(undefined)),
    removeTexture: vi.fn(() => kernelOk(undefined)),
    ensureSampler: vi.fn(() => kernelOk(1 as never)),
    removeSampler: vi.fn(() => kernelOk(undefined)),
    ensureMaterial: vi.fn((input: KernelStandardMaterialInput) => {
      materials.set(String(input.key), input);
      return kernelOk(1 as never);
    }),
    removeMaterial: vi.fn((key) => {
      materials.delete(String(key));
      return kernelOk(undefined);
    }),
    ensureSkin: vi.fn(() => kernelOk(undefined)),
    removeSkin: vi.fn(() => kernelOk(undefined)),
    syncIncremental: vi.fn((delta) => {
      for (const id of delta.removedEntityIds ?? []) objects.delete(id);
      for (const obj of delta.upserts ?? []) objects.set(obj.entityId, obj);
      return kernelOk({ revision: 1, activeObjects: objects.size } as never);
    }),
    dispose: vi.fn(),
  } as unknown as KernelSceneSource;
  const renderer = {
    kernel: { backendKind: 'rust-wgpu-wasm' },
    supportsScene4Bgl: false,
    supportsCompute: false,
    supportsForwardExtras: false,
    supportsExtendedLighting: false,
    createSceneSource: () => kernelOk(source),
  };
  return { source, renderer, materials, objects, customShaders };
}

function createSceneWorld() {
  const assets = new AssetRegistry();
  installDefaultAssetDecoders(assets);
  const world = new World({ assets });
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 4] } },
      { component: GlobalTransform },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
      },
    )
    .unwrap();
  return { world, assets };
}

beforeAll(async () => {
  cookTempDir = await mkdtemp(join(tmpdir(), 'forgeax-webgl2-mat-isolation-'));
  const assetsDir = join(cookTempDir, 'assets');
  await mkdir(assetsDir, { recursive: true });
  const grassSource = Materials.standard({
    surfaceModule: 'material_repro::grass',
    parameters: [],
    values: {},
    staticSwitches: { alphaClipping: false, alphaHash: false },
  });
  cookedWebgpuOnly = await cookMaterialVariant(
    assetsDir,
    WEBGPU_ONLY_GUID,
    'grass.wgsl',
    GRASS_WGSL,
    grassSource,
    'webgpu-storage',
  );
  cookedPortable = await cookMaterialVariant(
    assetsDir,
    PORTABLE_GUID,
    'grass.wgsl',
    GRASS_WGSL,
    grassSource,
  );
  const texturedSource = Materials.standard({
    surfaceModule: 'material_repro::textured_grass',
    parameters: [
      { name: 'tint', type: 'vec4', default: [1, 1, 1, 1] },
      { name: 'albedoMap', type: 'texture' },
    ],
    values: { tint: [0.5, 1, 0.5, 1] },
    staticSwitches: { alphaClipping: false, alphaHash: false },
  });
  cookedTexturedPortable = await cookMaterialVariant(
    assetsDir,
    TEXTURED_PORTABLE_GUID,
    'textured_grass.wgsl',
    TEXTURED_GRASS_WGSL,
    texturedSource,
  );
  installSharedCookedCatalog = prepareRuntimeAssetPublication([
    cookedWebgpuOnly.entry,
    cookedPortable.entry,
    cookedTexturedPortable.entry,
  ]);
}, 120_000);

afterAll(async () => {
  if (cookTempDir !== '') {
    await rm(cookTempDir, { recursive: true, force: true });
  }
});

describe('WebGL2 cooked material per-slot failure isolation & portable custom surface', {
  timeout: 120_000,
}, () => {
  it('isolates cold-start webgpu-only slot without default-material fallback, deduplicates diagnostics, and recovers live without touching healthy siblings', async () => {
    const { world, assets } = createSceneWorld();
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
    const standInGreen = assets
      .create(Materials.standard({ baseColor: [0.03, 0.8, 0.03, 1] }))
      .unwrap();
    const webgpuOnly = await admitCookedMaterial(assets, cookedWebgpuOnly);
    const portable = await admitCookedMaterial(assets, cookedPortable);

    const healthyEntity = world
      .spawn(
        { component: Transform, data: { pos: [-1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [healthyOrange] } },
      )
      .unwrap();
    const grassEntity = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [webgpuOnly] } },
      )
      .unwrap();

    const mock = createMockWebgl2KernelSource();
    const ecsSource = EcsSceneSource.create(mock.renderer as never).unwrap();
    const errors: Array<{ readonly code?: string; readonly detail?: Record<string, unknown> }> = [];
    ecsSource.setMaterialErrorListener((err) => errors.push(err as never));

    propagateTransforms(world);
    ecsSource.sync(world).unwrap();

    // Healthy entity renders; broken grass entity has 0 draws and 0 default grey fallback.
    expect(mock.objects.size).toBe(1);
    expect([...mock.objects.values()][0]?.materialKey).toBe(Number(healthyOrange));
    expect(mock.materials.has(String(Number(webgpuOnly)))).toBe(false);
    expect(mock.materials.has('__ecs_default_mat__')).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: 'material-specialization-not-cooked',
      detail: expect.objectContaining({
        entity: Number(grassEntity),
        slot: 0,
        materialHandle: Number(webgpuOnly),
        materialGuid: WEBGPU_ONLY_GUID,
      }),
    });

    // Steady-state frames do not spam duplicate diagnostics.
    ecsSource.sync(world).unwrap();
    expect(errors).toHaveLength(1);

    // Live rebind to Standard green WITHOUT touching or respawning healthyEntity.
    world.set(grassEntity, MeshRenderer, { materials: [standInGreen] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(2);
    expect([...mock.objects.values()].map((o) => o.materialKey).sort()).toEqual(
      [Number(healthyOrange), Number(standInGreen)].sort(),
    );

    // Live rebind to portable cooked custom-surface grass WITHOUT touching healthyEntity.
    world.set(grassEntity, MeshRenderer, { materials: [portable] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(2);
    const portableMat = mock.materials.get(String(Number(portable)));
    expect(
      mock.customShaders.get(String(portableMat?.customShaderKey))?.options?.uniformFallbackSurface,
    ).toBeDefined();
    expect(errors).toHaveLength(1);
    void healthyEntity;
    assets.dispose();
  });

  it('supports runtime hot-swap (Standard -> webgpu-only -> portable) and missing-projection drop-projection isolation', async () => {
    const { world, assets } = createSceneWorld();
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
    const standInGreen = assets
      .create(Materials.standard({ baseColor: [0.03, 0.8, 0.03, 1] }))
      .unwrap();
    const webgpuOnly = await admitCookedMaterial(assets, cookedWebgpuOnly);
    const portable = await admitCookedMaterial(assets, cookedPortable);

    world
      .spawn(
        { component: Transform, data: { pos: [-1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [healthyOrange] } },
      )
      .unwrap();
    const targetEntity = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [standInGreen] } },
      )
      .unwrap();

    const mock = createMockWebgl2KernelSource();
    const ecsSource = EcsSceneSource.create(mock.renderer as never).unwrap();
    const errors: unknown[] = [];
    ecsSource.setMaterialErrorListener((err) => errors.push(err));

    propagateTransforms(world);
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(2);

    // Hot-swap to webgpu-only: retracts only targetEntity, keeps healthyOrange.
    world.set(targetEntity, MeshRenderer, { materials: [webgpuOnly] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(1);
    expect(errors).toHaveLength(1);

    // Hot-swap to portable: both render again.
    world.set(targetEntity, MeshRenderer, { materials: [portable] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(2);

    // Uncooked custom surface with staticSwitches fails early at AssetRegistry.create:
    const uncookedResult = assets.create(
      Materials.standard({
        surfaceModule: 'material_repro::uncooked',
        parameters: [],
        values: {},
        staticSwitches: { alphaClipping: false, alphaHash: false },
      }),
    );
    expect(uncookedResult.ok).toBe(false);
    if (!uncookedResult.ok) {
      expect(uncookedResult.error.code).toBe('material-specialization-not-cooked');
    }

    // Runtime drop-projection simulation (exact probe-next.mjs drop-projection pattern on an unsynced handle):
    // isolates only targetEntity without drawing built-in grey/white default material.
    const droppedHandle = await admitCookedMaterial(assets, cookedTexturedPortable);
    const origGetProj = assets.getMaterialProjectionForPayload.bind(assets);
    const projSpy = vi
      .spyOn(assets, 'getMaterialProjectionForPayload')
      .mockImplementation((mat) => {
        const proj = origGetProj(mat);
        return proj?.materialGuid === TEXTURED_PORTABLE_GUID ? undefined : proj;
      });
    world.set(targetEntity, MeshRenderer, { materials: [droppedHandle] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(1);
    expect(mock.materials.has('__ecs_default_mat__')).toBe(false);
    expect(
      errors.some(
        (e) =>
          e.code === 'material-specialization-not-cooked' &&
          e.detail?.entity === Number(targetEntity) &&
          e.detail?.slot === 0 &&
          e.detail?.materialHandle === Number(droppedHandle),
      ),
    ).toBe(true);

    // Live recovery once projection is restored and MeshRenderer is rebound:
    projSpy.mockRestore();
    world.set(targetEntity, MeshRenderer, { materials: [portable] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(2);
    assets.dispose();
  });

  it('isolates mixed submeshes per slot and handles Visibility.hidden -> Visibility.visible transitions', async () => {
    const { world, assets } = createSceneWorld();
    const twoSubBox = assets.create(createTwoSubmeshBox()).unwrap();
    const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
    const webgpuOnly = await admitCookedMaterial(assets, cookedWebgpuOnly);
    const portable = await admitCookedMaterial(assets, cookedPortable);

    const mixedEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: twoSubBox } },
        { component: MeshRenderer, data: { materials: [healthyOrange, webgpuOnly] } },
      )
      .unwrap();
    const hiddenEntity = world
      .spawn(
        { component: Transform, data: { pos: [2, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: twoSubBox } },
        { component: MeshRenderer, data: { materials: [webgpuOnly, webgpuOnly] } },
        { component: Visibility, data: { state: VisibilityStateValue.hidden } },
      )
      .unwrap();

    const mock = createMockWebgl2KernelSource();
    const ecsSource = EcsSceneSource.create(mock.renderer as never).unwrap();
    const errors: Array<{ readonly code?: string; readonly detail?: Record<string, unknown> }> = [];
    ecsSource.setMaterialErrorListener((err) => errors.push(err as never));

    propagateTransforms(world);
    ecsSource.sync(world).unwrap();

    // Only submesh 0 of mixedEntity draws; hiddenEntity emits 0 diagnostics while hidden.
    expect(mock.objects.size).toBe(1);
    expect([...mock.objects.values()][0]?.submeshIndex).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.detail).toMatchObject({
      entity: Number(mixedEntity),
      slot: 1,
      materialGuid: WEBGPU_ONLY_GUID,
    });

    // Reveal hiddenEntity -> emits diagnostics for hiddenEntity without breaking mixedEntity submesh 0.
    world.set(hiddenEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(1);
    expect(errors.some((e) => e.detail?.entity === Number(hiddenEntity))).toBe(true);

    // Rebind mixedEntity slot 1 and hiddenEntity slots to portable -> all 4 submeshes draw!
    world.set(mixedEntity, MeshRenderer, { materials: [healthyOrange, portable] }).unwrap();
    world.set(hiddenEntity, MeshRenderer, { materials: [portable, portable] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(mock.objects.size).toBe(4);
    assets.dispose();
  });

  it('synthesizes WebGL2 uniform-only WGSL with zero storage buffers and <= 16 sampled textures for portable custom surfaces', async () => {
    const { world, assets } = createSceneWorld();
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const texturedPortable = await admitCookedMaterial(assets, cookedTexturedPortable);

    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [texturedPortable] } },
      )
      .unwrap();

    const mock = createMockWebgl2KernelSource();
    const ecsSource = EcsSceneSource.create(mock.renderer as never).unwrap();
    propagateTransforms(world);
    ecsSource.sync(world).unwrap();

    // Any layoutFamilyId === 0 shader actually compiled on WebGL2 (e.g. prewarmed ShadowCaster)
    // must be the webgl2/uniform-fallback variant with zero var<storage>.
    const layout0Shaders = [...mock.customShaders.values()].filter(
      (entry) => entry.options?.layoutFamilyId === 0,
    );
    expect(layout0Shaders.length).toBeGreaterThan(0);
    for (const entry of layout0Shaders) {
      expect(entry.code).not.toContain('var<storage');
    }

    const matInput = mock.materials.get(String(Number(texturedPortable)));
    const shaderEntry = mock.customShaders.get(String(matInput?.customShaderKey));
    expect(shaderEntry?.options?.uniformFallbackSurface).toBeDefined();
    const spec = shaderEntry?.options?.uniformFallbackSurface;
    if (spec === undefined) throw new Error('Missing uniformFallbackSurface');
    const effFlags = resolveEffectiveCustomSurfaceVariantFlags(spec, UNIFORM_PBR_FLAGS_ALL);
    const wgsl = buildKernelUniformCustomSurfaceWgsl({
      spec,
      skinned: false,
      ltcManualBilinear: false,
      featureFlags: effFlags,
    });
    expect(wgsl).not.toContain('var<storage');
    expect(wgsl).toContain('u_custom_params');
    expect(wgsl).toContain('evaluate_surface');

    const layouts = buildUniformCustomSurfaceBindGroupLayouts(spec, 'standard', true, effFlags);
    expect(layouts).toHaveLength(1);
    const sampledCount = (layouts[0] ?? []).filter((entry) => entry.texture !== undefined).length;
    expect(sampledCount).toBeLessThanOrEqual(16);
    assets.dispose();
  });

  it('isolates and live-recovers across RenderPublisher -> ReceivedAssetTable -> ReceivedReplica (Render Worker path)', async () => {
    const { world, assets } = createSceneWorld();
    const mesh = assets.create(createTwoSubmeshBox()).unwrap();
    const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
    const webgpuOnly = await admitCookedMaterial(assets, cookedWebgpuOnly);
    const portable = await admitCookedMaterial(assets, cookedPortable);

    const healthyEntity = world
      .spawn(
        { component: Transform, data: { pos: [-1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [healthyOrange, healthyOrange] } },
      )
      .unwrap();
    const brokenEntity = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [webgpuOnly, webgpuOnly] } },
      )
      .unwrap();
    const mixedEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [healthyOrange, webgpuOnly] } },
      )
      .unwrap();
    propagateTransforms(world);

    const identity = { source: 'worker-test', epoch: 1 };
    const publisher = createRenderPublisher(world, assets, identity, WEBGL2_CAPS);

    // Set up Render Worker receiver world + replica + EcsSceneSource on wgpu-webgl2.
    const receiverAssets = new AssetRegistry();
    installDefaultAssetDecoders(receiverAssets);
    const receivedTable = createReceivedAssetTable({
      assets: receiverAssets,
      targetSource: () => undefined,
    });
    const receiverWorld = new World({ assets: receiverAssets });
    const cameraTargets = createReceivedCameraTargets();
    const replica = createReceivedReplica(
      receiverWorld,
      cameraTargets,
      (h) => receivedTable.handles.get(h) as number | undefined,
    );
    const mock = createMockWebgl2KernelSource();
    const receiverEcsSource = EcsSceneSource.create(mock.renderer as never).unwrap();
    const workerDiagnostics: Array<{
      readonly code?: string;
      readonly detail?: Record<string, unknown>;
    }> = [];
    receiverEcsSource.setMaterialErrorListener((err) => workerDiagnostics.push(err as never));

    let acceptedMeta: ReturnType<typeof decodeRenderPublication> extends {
      ok: true;
      value: infer V;
    }
      ? V extends { metadata: infer M }
        ? M | undefined
        : never
      : never;

    const pumpFrame = () => {
      propagateTransforms(world);
      const prepared = publisher.prepare(0.016, false).unwrap();
      const wire = encodeRenderPublication(prepared.packet);
      prepared.accept();
      const decoded = decodeRenderPublication(wire, acceptedMeta).unwrap();
      acceptedMeta = decoded.metadata;
      receivedTable.accept(decoded).unwrap();
      applyReceivedScene(receiverWorld, replica, decoded, () =>
        receivedTable.takeMappingChange(),
      ).unwrap();
      propagateTransforms(receiverWorld);
      receiverEcsSource.sync(receiverWorld).unwrap();
      return decoded;
    };

    const syncedSourceEntities: number[][] = [];
    const origSyncInc = mock.source.syncIncremental.bind(mock.source);
    mock.source.syncIncremental = vi.fn((delta) => {
      const seen = new Set<number>();
      for (const u of delta.upserts ?? []) {
        const localEnt = entityNumFromRowId(u.entityId);
        const srcEnt = replica.source(localEnt as never) ?? localEnt;
        seen.add(srcEnt);
      }
      syncedSourceEntities.push([...seen].sort((a, b) => a - b));
      return origSyncInc(delta);
    }) as never;

    // Frame 1: healthyEntity (2 submeshes) + mixedEntity submesh 0 = 3 draws; brokenEntity = 0 draws.
    pumpFrame();
    expect(syncedSourceEntities.at(-1)).toEqual(
      [Number(healthyEntity), Number(mixedEntity)].sort((a, b) => a - b),
    );
    expect(mock.objects.size).toBe(3);
    expect(mock.materials.has('__ecs_default_mat__')).toBe(false);
    expect(
      workerDiagnostics.some(
        (d) =>
          d.code === 'material-specialization-not-cooked' &&
          d.detail?.entity === Number(brokenEntity) &&
          d.detail?.materialHandle === Number(webgpuOnly) &&
          d.detail?.materialGuid === WEBGPU_ONLY_GUID,
      ),
    ).toBe(true);
    expect(
      workerDiagnostics.some(
        (d) =>
          d.code === 'material-specialization-not-cooked' &&
          d.detail?.entity === Number(mixedEntity) &&
          d.detail?.slot === 1,
      ),
    ).toBe(true);

    // Frame 2: live rebind brokenEntity & mixedEntity slot 1 to portable WITHOUT touching healthyEntity!
    world.set(brokenEntity, MeshRenderer, { materials: [portable, portable] }).unwrap();
    world.set(mixedEntity, MeshRenderer, { materials: [healthyOrange, portable] }).unwrap();
    pumpFrame();
    expect(syncedSourceEntities.at(-1)).toEqual(
      [Number(brokenEntity), Number(mixedEntity)].sort((a, b) => a - b),
    );
    // All 3 entities * 2 submeshes = 6 objects now render on the WebGL2 receiver!
    expect(mock.objects.size).toBe(6);

    receivedTable.dispose();
    receiverAssets.dispose();
    publisher.dispose();
    assets.dispose();
  });
});
