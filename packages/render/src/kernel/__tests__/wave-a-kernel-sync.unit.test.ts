import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  type KernelStandardSceneRenderer,
  type MeshId,
  ok,
  type SceneVelocityDrawItem,
  type SceneVelocityKernelFeatureHandle,
  type ShaderProgramId,
  TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  GpuTextureAsset,
  MaterialAsset,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createCloudKernelFeature } from '../../cloud/kernel-feature';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials, SPRITE_PREMULTIPLIED_ALPHA_BLEND } from '../../materials';
import { EcsAssetSync } from '../ecs-asset-sync';
import { EcsSceneSource } from '../ecs-scene-source';
import { EcsSceneVelocitySync, type VelocityMeshRecordLike } from '../ecs-scene-velocity-sync';

function createMockKernelAssets() {
  let nextId = 1;
  const registeredShaders: {
    readonly id: number;
    readonly code: string;
    readonly label?: string;
    readonly computeEntryPoint?: string;
    readonly fragmentEntryPoint?: string;
  }[] = [];
  const createBuffer = vi.fn(() => ok(nextId++ as BufferId));
  const writeBuffer = vi.fn(() => ok(undefined));
  const destroyBuffer = vi.fn(() => ok(undefined));
  const createTexture = vi.fn(() => ok(nextId++ as TextureId));
  const destroyTexture = vi.fn(() => ok(undefined));
  const registerShaderProgram = vi.fn(
    (desc: {
      readonly code: string;
      readonly label?: string;
      readonly computeEntryPoint?: string;
      readonly fragmentEntryPoint?: string;
    }) => {
      const id = nextId++;
      registeredShaders.push({
        id,
        code: desc.code,
        ...(desc.label === undefined ? {} : { label: desc.label }),
        ...(desc.computeEntryPoint === undefined
          ? {}
          : { computeEntryPoint: desc.computeEntryPoint }),
        ...(desc.fragmentEntryPoint === undefined
          ? {}
          : { fragmentEntryPoint: desc.fragmentEntryPoint }),
      });
      return ok(id as ShaderProgramId);
    },
  );
  const assets = {
    registerShaderProgram,
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    createBuffer,
    writeBuffer,
    destroyBuffer,
    createTexture,
    writeTexture: vi.fn(() => ok(undefined)),
    destroyTexture,
    createSampler: vi.fn(() => ok(nextId++ as never)),
    destroySampler: vi.fn(() => ok(undefined)),
  } as unknown as KernelAssetApi;
  return {
    assets,
    registeredShaders,
    createBuffer,
    writeBuffer,
    destroyBuffer,
    createTexture,
    destroyTexture,
    registerShaderProgram,
  };
}

function createStubSceneSource() {
  const materials = new Map<KernelResourceKey, KernelStandardMaterialInput>();
  const source = {
    namespace: 'wave-a-test',
    hasMesh: () => false,
    ensureMesh: () => ok(1 as MeshId),
    removeMesh: () => {},
    hasMaterial: (key: KernelResourceKey) => materials.has(key),
    ensureMaterial: (input: KernelStandardMaterialInput) => {
      materials.set(input.key, input);
      return ok(1 as never);
    },
    removeMaterial: (key: KernelResourceKey) => {
      materials.delete(key);
    },
    hasTexture: () => false,
    ensureTexture: () => ok(1 as TextureId),
    removeTexture: () => {},
    registerCustomShader: () => ok(1 as ShaderProgramId),
    syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0, skipped: false }),
    dispose: () => {},
  } as unknown as KernelSceneSource;
  return { source, materials };
}

const VOLUME_GENERATOR_WGSL = `
@group(0) @binding(0) var<storage, read_write> generatorVolume: array<u32>;
@group(0) @binding(1) var<uniform> generatorExtent: vec4<u32>;

fn volumeValue(coord: vec3<u32>, extent: vec3<u32>) -> f32 {
  return f32(coord.x + coord.y + coord.z + 1u) / f32(extent.x + extent.y + extent.z);
}

@compute @workgroup_size(4, 4, 4)
fn cs_generator_volume(@builtin(global_invocation_id) gid: vec3<u32>) {
  let extent = generatorExtent.xyz;
  let wordsPerRow = generatorExtent.w;
  if (gid.x >= wordsPerRow || gid.y >= extent.y || gid.z >= extent.z) { return; }
  var word = 0u;
  for (var lane = 0u; lane < 4u; lane = lane + 1u) {
    let x = gid.x * 4u + lane;
    if (x < extent.x) {
      let v = clamp(volumeValue(vec3<u32>(x, gid.y, gid.z), extent), 0.0, 1.0);
      word = word | (u32(round(v * 255.0)) << (lane * 8u));
    }
  }
  generatorVolume[(gid.z * extent.y + gid.y) * wordsPerRow + gid.x] = word;
}
`;

function createWorldWithVolumeGenerator() {
  const genGuid = '11111111-1111-4111-8111-1111111111a1';
  const genHandle = 101 as unknown as AssetHandle;
  const gpuTexHandle = 102 as unknown as AssetHandle;
  const matHandle = 104 as unknown as AssetHandle;

  const genAsset: TextureGeneratorAsset = {
    kind: 'texture-generator',
    parameters: [],
    values: {},
    inputs: {},
    transient: {},
    outputs: {
      volume: {
        shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
      },
    },
    passes: [
      {
        name: 'fill-volume',
        kind: 'compute-volume',
        program: { module: 'test::wave_a_compute_vol' },
        reads: [],
        writes: ['volume'],
      },
    ],
    programs: {
      schemaVersion: 1,
      entries: [
        {
          identifier: 'test::wave_a_compute_vol',
          hash: 'wave-a-vol-v1',
          wgsl: VOLUME_GENERATOR_WGSL,
        },
      ],
    },
  };
  const gpuTex: GpuTextureAsset = {
    kind: 'gpu-texture',
    shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    source: { kind: 'generated', generator: genGuid, output: 'volume' },
  };
  const baseRegistry = new AssetRegistry();
  const meshHandle = baseRegistry.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const matAsset = Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: gpuTexHandle });
  const syntheticMap = new Map<number, unknown>([
    [Number(genHandle), genAsset],
    [Number(gpuTexHandle), gpuTex],
    [Number(matHandle), matAsset],
  ]);
  const syntheticAssets = new Proxy(baseRegistry, {
    get(target, prop, receiver) {
      if (prop === 'findByGuid') {
        return (guid: string) => (guid === genGuid ? genHandle : target.findByGuid(guid));
      }
      if (prop === 'validate' || prop === 'retain' || prop === 'release') {
        return (handle: AssetHandle) =>
          syntheticMap.has(Number(handle))
            ? ok(undefined)
            : (target[prop] as (h: AssetHandle) => unknown)(handle);
      }
      if (prop === 'revision') {
        return (handle: AssetHandle) =>
          syntheticMap.has(Number(handle)) ? ok(1) : target.revision(handle);
      }
      if (prop === 'snapshot') {
        return (handle: AssetHandle) =>
          syntheticMap.has(Number(handle))
            ? ok({
                read<T>(h: number) {
                  const v = syntheticMap.get(h);
                  return v === undefined ? { ok: false as const } : ok(v as T);
                },
                dispose() {},
              })
            : target.snapshot(handle);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const world = new World({ assets: syntheticAssets });
  world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [matHandle] } },
    )
    .unwrap();
  return { world };
}

describe('CAP-P0-2: EcsSceneSource real supportsCompute propagation', () => {
  it('activates raster fallback on WebGL2 when renderer.supportsCompute is false without kernel.capabilities', () => {
    const mockAssets = createMockKernelAssets();
    const { source } = createStubSceneSource();
    const mockRenderer = {
      kernel: {
        assets: mockAssets.assets,
        supportsCompute: () => false,
      },
      supportsCompute: false,
      supportsScene4Bgl: false,
      createSceneSource: () => ok(source),
      registerExternalTexture: vi.fn(),
      unregisterExternalTexture: vi.fn(() => true),
      registerFeature: vi.fn(() => ok(undefined)),
      unregisterFeature: vi.fn(() => true),
    } as unknown as KernelStandardSceneRenderer;

    const ecsSource = EcsSceneSource.create(mockRenderer).unwrap();
    const { world } = createWorldWithVolumeGenerator();
    ecsSource.sync(world).unwrap();
    ecsSource.prepareTextureBakes();

    expect(mockAssets.registeredShaders.some((s) => s.computeEntryPoint !== undefined)).toBe(false);
    expect(
      mockAssets.registeredShaders.some(
        (s) => s.fragmentEntryPoint === 'fs_volume_slice' && s.label?.endsWith('.raster-fallback'),
      ),
    ).toBe(true);
    ecsSource.dispose();
  });

  it('reads kernel.supportsCompute() when renderer.supportsCompute is omitted and selects compute path when true', () => {
    const mockAssets = createMockKernelAssets();
    const { source } = createStubSceneSource();
    const mockRenderer = {
      kernel: {
        assets: mockAssets.assets,
        supportsCompute: () => true,
      },
      supportsScene4Bgl: true,
      createSceneSource: () => ok(source),
      registerExternalTexture: vi.fn(),
      unregisterExternalTexture: vi.fn(() => true),
      registerFeature: vi.fn(() => ok(undefined)),
      unregisterFeature: vi.fn(() => true),
    } as unknown as KernelStandardSceneRenderer;

    const ecsSource = EcsSceneSource.create(mockRenderer).unwrap();
    const { world } = createWorldWithVolumeGenerator();
    ecsSource.sync(world).unwrap();
    ecsSource.prepareTextureBakes();

    expect(
      mockAssets.registeredShaders.some((s) => s.computeEntryPoint === 'cs_generator_volume'),
    ).toBe(true);
    expect(mockAssets.registeredShaders.some((s) => s.label?.endsWith('.raster-fallback'))).toBe(
      false,
    );
    ecsSource.dispose();
  });

  it('honors explicit renderer.supportsCompute: false even when supportsScene4Bgl is true', () => {
    const mockAssets = createMockKernelAssets();
    const { source } = createStubSceneSource();
    const mockRenderer = {
      kernel: { assets: mockAssets.assets },
      supportsCompute: false,
      supportsScene4Bgl: true,
      createSceneSource: () => ok(source),
      registerExternalTexture: vi.fn(),
      unregisterExternalTexture: vi.fn(() => true),
      registerFeature: vi.fn(() => ok(undefined)),
      unregisterFeature: vi.fn(() => true),
    } as unknown as KernelStandardSceneRenderer;

    const ecsSource = EcsSceneSource.create(mockRenderer).unwrap();
    const { world } = createWorldWithVolumeGenerator();
    ecsSource.sync(world).unwrap();
    ecsSource.prepareTextureBakes();

    expect(mockAssets.registeredShaders.some((s) => s.computeEntryPoint !== undefined)).toBe(false);
    expect(mockAssets.registeredShaders.some((s) => s.label?.endsWith('.raster-fallback'))).toBe(
      true,
    );
    ecsSource.dispose();
  });
});

describe('MAT-P0-8: EcsAssetSync alphaMode (0=preserve, 1=opaque, 2=premultiplied) and sprite premultiplied fix', () => {
  it('decodes MaterialAsset.values.alphaMode 0=preserve, 1=opaque, 2=premultiplied accurately', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const { source, materials } = createStubSceneSource();
    const sync = new EcsAssetSync(source);

    // 0 = 'preserve': opaque by default; with explicit passes and baseColor alpha < 1 preserves authored alpha (`noBlending: true`).
    const preserveOpaque = assets
      .create(Materials.standard({ baseColor: [0.8, 0.4, 0.2, 0.5], alphaMode: 'preserve' }))
      .unwrap();
    sync.ensureMaterial(world, preserveOpaque);
    const outPreserve = materials.get(Number(preserveOpaque));
    expect(outPreserve).toMatchObject({
      transparent: false,
      alphaMode: 'opaque',
      noBlending: true,
    });
    expect(outPreserve?.alphaCutoff).toBeUndefined();
    expect(outPreserve?.premultipliedAlpha).toBeUndefined();

    // 1 = 'opaque': MUST NOT be misclassified as 'mask'; disables preserveAuthoredAlpha (`noBlending` omitted).
    const opaqueForced = assets
      .create(Materials.standard({ baseColor: [0.8, 0.4, 0.2, 0.5], alphaMode: 'opaque' }))
      .unwrap();
    sync.ensureMaterial(world, opaqueForced);
    const outOpaque = materials.get(Number(opaqueForced));
    expect(outOpaque).toMatchObject({
      transparent: false,
      alphaMode: 'opaque',
    });
    expect(outOpaque?.alphaCutoff).toBeUndefined();
    expect(outOpaque?.noBlending).toBeUndefined();
    expect(outOpaque?.premultipliedAlpha).toBeUndefined();

    // Alpha masking is driven solely by `alphaCutoff > 0`.
    const masked = assets
      .create(
        Materials.standard({ baseColor: [1, 1, 1, 1], alphaMode: 'opaque', alphaCutoff: 0.4 }),
      )
      .unwrap();
    sync.ensureMaterial(world, masked);
    expect(materials.get(Number(masked))).toMatchObject({
      transparent: false,
      alphaMode: 'mask',
      alphaCutoff: 0.4,
    });

    // 2 = 'premultiplied' without blend state: sets premultipliedAlpha: true without forcing transparent.
    const premulOpaque = assets
      .create(
        Materials.standard({
          baseColor: [0.5, 0.25, 0.1, 0.5],
          alphaMode: 'premultiplied',
        }),
      )
      .unwrap();
    sync.ensureMaterial(world, premulOpaque);
    const outPremulOpaque = materials.get(Number(premulOpaque));
    expect(outPremulOpaque).toMatchObject({
      transparent: false,
      alphaMode: 'opaque',
      premultipliedAlpha: true,
    });

    // 2 = 'premultiplied' WITH PREMULTIPLIED_BLEND: keeps straight baseColor (does not unpremultiply!) + sets premultipliedAlpha & blendMode.
    const premulBlended = assets
      .create(
        Materials.standard({
          baseColor: [0.5, 0.25, 0.1, 0.5],
          alphaMode: 'premultiplied',
          renderState: { blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND, depthWriteEnabled: false },
        }),
      )
      .unwrap();
    sync.ensureMaterial(world, premulBlended);
    const outPremulBlended = materials.get(Number(premulBlended));
    expect(outPremulBlended).toMatchObject({
      transparent: true,
      alphaMode: 'blend',
      premultipliedAlpha: true,
      blendMode: 'premultiplied',
    });
    expect(outPremulBlended?.baseColor?.[0]).toBeCloseTo(0.5, 5);
    expect(outPremulBlended?.baseColor?.[1]).toBeCloseTo(0.25, 5);
    expect(outPremulBlended?.baseColor?.[2]).toBeCloseTo(0.1, 5);
    expect(outPremulBlended?.baseColor?.[3]).toBeCloseTo(0.5, 5);

    // Legacy PREMULTIPLIED_BLEND with alphaMode: 'preserve' (0): unpremultiplies baseColor so shader premultiply does not double-multiply.
    const legacyPremulBlend = assets
      .create(
        Materials.standard({
          baseColor: [0.25, 0.125, 0.05, 0.5],
          alphaMode: 'preserve',
          renderState: { blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND, depthWriteEnabled: false },
        }),
      )
      .unwrap();
    sync.ensureMaterial(world, legacyPremulBlend);
    const outLegacy = materials.get(Number(legacyPremulBlend));
    expect(outLegacy).toMatchObject({
      transparent: true,
      alphaMode: 'blend',
      premultipliedAlpha: true,
      blendMode: 'premultiplied',
    });
    expect(outLegacy?.baseColor?.[0]).toBeCloseTo(0.5, 5);
    expect(outLegacy?.baseColor?.[1]).toBeCloseTo(0.25, 5);
    expect(outLegacy?.baseColor?.[2]).toBeCloseTo(0.1, 5);
    expect(outLegacy?.baseColor?.[3]).toBeCloseTo(0.5, 5);
  });

  it('emits premultipliedAlpha: true and blendMode: premultiplied on premultiplied sprite materials', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const { source, materials } = createStubSceneSource();
    const sync = new EcsAssetSync(source);

    const spriteAsset: MaterialAsset = {
      kind: 'material',
      colorSpace: 'linear',
      values: { colorTint: [1, 1, 1, 0.5] },
      passes: [
        {
          name: 'forward',
          program: { module: 'forgeax::sprite' },
          renderState: { blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND, depthWriteEnabled: false },
        },
      ],
    };
    const spriteHandle = assets.create(spriteAsset).unwrap();
    sync.ensureMaterial(world, spriteHandle);
    const outSprite = materials.get(Number(spriteHandle));
    expect(outSprite).toMatchObject({
      transparent: true,
      alphaMode: 'blend',
      premultipliedAlpha: true,
      blendMode: 'premultiplied',
    });
    expect('premultiplied' in (outSprite ?? {})).toBe(false);
  });
});

describe('VTX-P0-1 item 7: EcsSceneVelocitySync split-stream Stream 0 reuse without duplicate GPU buffers', () => {
  function setupVelocityScene() {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const matHandle = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        {
          component: GlobalTransform,
          data: {
            world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          },
        },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    let lastDraws: readonly SceneVelocityDrawItem[] = [];
    const feature = {
      setDraws: vi.fn((draws: readonly SceneVelocityDrawItem[]) => {
        lastDraws = draws;
      }),
    } as unknown as SceneVelocityKernelFeatureHandle;
    return { world, assets, meshHandle, entity, feature, getDraws: () => lastDraws };
  }

  it('reuses meshId Stream 0 with zero createBuffer/writeBuffer calls when hasSplitStreams && !skinned && !hasExternalVb', () => {
    const { world, meshHandle, feature, getDraws } = setupVelocityScene();
    const mockAssets = createMockKernelAssets();
    const reusable: VelocityMeshRecordLike = {
      meshId: 42 as MeshId,
      skinned: false,
      indexCount: 36,
      vertexCount: 24,
      isUint32Index: false,
      hasSplitStreams: true,
      hasExternalVb: false,
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
    };

    const velSync = new EcsSceneVelocitySync(mockAssets.assets, (handle: AssetHandle) =>
      handle === meshHandle ? reusable : undefined,
    );
    velSync.sync(world, feature);

    expect(mockAssets.createBuffer).not.toHaveBeenCalled();
    expect(mockAssets.writeBuffer).not.toHaveBeenCalled();
    const draws = getDraws();
    expect(draws).toHaveLength(1);
    expect(draws[0]).toMatchObject({
      meshId: 42,
      vertexCount: 24,
      indexCount: 36,
      isUint32: false,
    });
    expect(draws[0]?.vertexBuf).toBeUndefined();
    expect(draws[0]?.indexBuf).toBeUndefined();

    // Disposing a meshId-reusing cache must not invoke destroyBuffer on undefined handles.
    velSync.dispose();
    expect(mockAssets.destroyBuffer).not.toHaveBeenCalled();
  });

  it.each([
    ['hasSplitStreams: false', { hasSplitStreams: false, skinned: false, hasExternalVb: false }],
    ['skinned: true', { hasSplitStreams: true, skinned: true, hasExternalVb: false }],
    ['hasExternalVb: true', { hasSplitStreams: true, skinned: false, hasExternalVb: true }],
  ] as const)('falls back to private position/index buffers when record has %s', (_label, flags) => {
    const { world, meshHandle, feature, getDraws } = setupVelocityScene();
    const mockAssets = createMockKernelAssets();
    const record: VelocityMeshRecordLike = {
      meshId: 99 as MeshId,
      indexCount: 36,
      vertexCount: 24,
      isUint32Index: false,
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
      ...flags,
    };
    const velSync = new EcsSceneVelocitySync(mockAssets.assets, (handle) =>
      handle === meshHandle ? record : undefined,
    );
    velSync.sync(world, feature);

    expect(mockAssets.createBuffer).toHaveBeenCalledTimes(2);
    expect(mockAssets.writeBuffer).toHaveBeenCalledTimes(2);
    const draws = getDraws();
    expect(draws).toHaveLength(1);
    expect(draws[0]?.meshId).toBeUndefined();
    expect(draws[0]?.vertexBuf).toBeDefined();
    expect(draws[0]?.indexBuf).toBeDefined();

    velSync.dispose();
    expect(mockAssets.destroyBuffer).toHaveBeenCalledTimes(2);
  });

  it('destroys old fallback buffers when a mesh upgrades to split-stream meshId reuse at the same revision', () => {
    const { world, meshHandle, feature, getDraws } = setupVelocityScene();
    const mockAssets = createMockKernelAssets();
    let liveRecord: VelocityMeshRecordLike | undefined;

    const velSync = new EcsSceneVelocitySync(mockAssets.assets, (handle) =>
      handle === meshHandle ? liveRecord : undefined,
    );

    // Frame 1: no split-stream record yet -> allocates private VB + IB.
    velSync.sync(world, feature);
    expect(mockAssets.createBuffer).toHaveBeenCalledTimes(2);
    expect(getDraws()[0]?.meshId).toBeUndefined();
    expect(getDraws()[0]?.vertexBuf).toBeDefined();

    // Frame 2: split-stream mesh record becomes live at same asset revision -> frees private VB + IB and switches to meshId.
    liveRecord = {
      meshId: 77 as MeshId,
      skinned: false,
      indexCount: 36,
      vertexCount: 24,
      isUint32Index: false,
      hasSplitStreams: true,
      hasExternalVb: false,
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
    };
    velSync.sync(world, feature);
    expect(mockAssets.createBuffer).toHaveBeenCalledTimes(2);
    expect(mockAssets.destroyBuffer).toHaveBeenCalledTimes(2);
    expect(getDraws()[0]).toMatchObject({ meshId: 77 });
    expect(getDraws()[0]?.vertexBuf).toBeUndefined();

    velSync.dispose();
  });

  it('excludes single-layer-medium, transmissive, and transparent-queue materials while keeping opaque/alphaHash draws with renderLayers', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const opaqueMat = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
    const alphaHashMat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 0.5], alphaHash: true }))
      .unwrap();
    const transmissiveMat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], transmission: 0.8 }))
      .unwrap();
    const transparentMat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 0.5], queue: 3000 }))
      .unwrap();
    const waterMat = assets
      .create({
        kind: 'material',
        surface: { model: 'single-layer-medium' },
        passes: [{ name: 'color', program: { module: 'forgeax::single-layer-medium' } }],
        values: {},
      } as unknown as MaterialAsset)
      .unwrap();
    const spawnWith = (mat: AssetHandle, renderLayers: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [mat], renderLayers } },
        )
        .unwrap();

    spawnWith(opaqueMat, 0b01);
    spawnWith(alphaHashMat, 0b100);
    spawnWith(transmissiveMat, 0b01);
    spawnWith(transparentMat, 0b01);
    spawnWith(waterMat, 0b10);

    let lastDraws: readonly SceneVelocityDrawItem[] = [];
    const feature = {
      setDraws: vi.fn((draws: readonly SceneVelocityDrawItem[]) => {
        lastDraws = draws;
      }),
    } as unknown as SceneVelocityKernelFeatureHandle;
    const mockAssets = createMockKernelAssets();
    const velSync = new EcsSceneVelocitySync(mockAssets.assets);
    velSync.sync(world, feature);

    expect(lastDraws).toHaveLength(2);
    expect(lastDraws.map((d) => d.renderLayers)).toEqual([0b01, 0b100]);
    velSync.dispose();
  });

  it('slices mixed multi-submesh meshes using MeshAsset materialSlots defaults and never emits unmasked draws for alpha-cutout or transparent submeshes', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const baseBox = createBoxGeometry(1, 1, 1).unwrap();
    const opaqueMat = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
    const maskedTexHandle = assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(16).fill(255),
      })
      .unwrap();
    const maskedMat = assets
      .create(
        Materials.standard({
          baseColor: [0.3, 0.6, 0.2, 1],
          alphaCutoff: 0.5,
          baseColorTexture: maskedTexHandle,
        }),
      )
      .unwrap();
    const transparentMat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 0.5], queue: 3000 }))
      .unwrap();

    const mixedMeshHandle = assets
      .create({
        ...baseBox,
        submeshes: [
          {
            indexOffset: 0,
            indexCount: 12,
            vertexCount: 24,
            topology: 'triangle-list',
            materialSlot: 0,
          },
          {
            indexOffset: 12,
            indexCount: 12,
            vertexCount: 24,
            topology: 'triangle-list',
            materialSlot: 1,
          },
          {
            indexOffset: 24,
            indexCount: 12,
            vertexCount: 24,
            topology: 'triangle-list',
            materialSlot: 2,
          },
        ],
        materialSlots: [
          { slotName: 'stone', defaultMaterial: opaqueMat },
          { slotName: 'foliage', defaultMaterial: maskedMat },
          { slotName: 'glass', defaultMaterial: transparentMat },
        ],
      })
      .unwrap();
    const allOpaqueMeshHandle = assets
      .create({
        ...baseBox,
        submeshes: [
          {
            indexOffset: 0,
            indexCount: 18,
            vertexCount: 24,
            topology: 'triangle-list',
            materialSlot: 0,
          },
          {
            indexOffset: 18,
            indexCount: 18,
            vertexCount: 24,
            topology: 'triangle-list',
            materialSlot: 1,
          },
        ],
        materialSlots: [
          { slotName: 'stoneA', defaultMaterial: opaqueMat },
          { slotName: 'stoneB', defaultMaterial: opaqueMat },
        ],
      })
      .unwrap();

    // Sponza-like entity: MeshRenderer.materials is empty, relying on MeshAsset.materialSlots defaults.
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: mixedMeshHandle } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([2, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: allOpaqueMeshHandle } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();

    let lastDraws: readonly SceneVelocityDrawItem[] = [];
    const feature = {
      setDraws: vi.fn((draws: readonly SceneVelocityDrawItem[]) => {
        lastDraws = draws;
      }),
    } as unknown as SceneVelocityKernelFeatureHandle;

    // Case 1: alpha texture not resolved -> masked submesh is omitted (never falls back to unmasked).
    const mockAssets1 = createMockKernelAssets();
    const velSyncNoTex = new EcsSceneVelocitySync(mockAssets1.assets);
    velSyncNoTex.sync(world, feature);
    expect(lastDraws).toHaveLength(2);
    expect(lastDraws[0]).toMatchObject({ firstIndex: 0, indexCount: 12 });
    expect(lastDraws[0]?.alphaCutoff).toBeUndefined();
    expect(lastDraws[1]).toMatchObject({ indexCount: 36 });
    expect(lastDraws[1]?.firstIndex).toBeUndefined();
    velSyncNoTex.dispose();

    // Case 2: alpha texture resolved -> masked submesh emits alphaCutoff + exact submesh index slice.
    const mockAssets2 = createMockKernelAssets();
    const velSyncWithTex = new EcsSceneVelocitySync(mockAssets2.assets, undefined, {
      lookupTextureId: (h) => (h === maskedTexHandle ? (77 as TextureId) : undefined),
    });
    velSyncWithTex.sync(world, feature);
    expect(lastDraws).toHaveLength(3);
    expect(lastDraws[0]).toMatchObject({ firstIndex: 0, indexCount: 12 });
    expect(lastDraws[1]).toMatchObject({
      firstIndex: 12,
      indexCount: 12,
      alphaCutoff: 0.5,
      alphaTextureId: 77,
      baseColorAlpha: 1,
      cullMode: 'back',
    });
    expect(lastDraws[2]).toMatchObject({ indexCount: 36 });
    velSyncWithTex.dispose();
  });

  it('propagates UV transform, flipY, baseColorAlpha, alphaTexture/alphaChannel, and cullMode on masked velocity draws', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const makeTex = () =>
      assets
        .create({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array(16).fill(255),
        })
        .unwrap();
    const albedoTex = makeTex();
    const alphaMaskTex = makeTex();

    const foliageMatAsset: MaterialAsset = {
      kind: 'material',
      colorSpace: 'linear',
      values: {
        baseColor: [0.4, 0.7, 0.2, 0.85],
        alphaCutoff: 0.35,
        flipY: 1,
        baseColorTexture: {
          texture: albedoTex,
          coordinates: {
            transform: {
              scale: [2, 3],
              offset: [0.25, 0.5],
              rotation: 0,
            },
          },
        } as unknown as AssetHandle,
        alphaTexture: alphaMaskTex,
        alphaChannel: 1,
      },
      passes: [
        {
          name: 'forward',
          program: { module: 'forgeax::standard-pbr' },
          renderState: { cullMode: 'none' },
        },
      ],
    };
    const foliageMat = assets.create(foliageMatAsset).unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [foliageMat] } },
      )
      .unwrap();

    let lastDraws: readonly SceneVelocityDrawItem[] = [];
    const feature = {
      setDraws: vi.fn((draws: readonly SceneVelocityDrawItem[]) => {
        lastDraws = draws;
      }),
    } as unknown as SceneVelocityKernelFeatureHandle;

    // Missing alphaMaskTex lookup omits the masked draw instead of drawing unmasked.
    const mockAssetsPartial = createMockKernelAssets();
    const velPartial = new EcsSceneVelocitySync(mockAssetsPartial.assets, undefined, {
      lookupTextureId: (h) => (h === albedoTex ? (81 as TextureId) : undefined),
    });
    velPartial.sync(world, feature);
    expect(lastDraws).toHaveLength(0);
    velPartial.dispose();

    // Both textures resolved -> exact forward-opaque parity fields emitted.
    const mockAssetsFull = createMockKernelAssets();
    const velFull = new EcsSceneVelocitySync(mockAssetsFull.assets, undefined, {
      lookupTextureId: (h) =>
        h === albedoTex ? (81 as TextureId) : h === alphaMaskTex ? (82 as TextureId) : undefined,
    });
    velFull.sync(world, feature);
    expect(lastDraws).toHaveLength(1);
    expect(lastDraws[0]).toMatchObject({
      alphaCutoff: 0.35,
      alphaTextureId: 81,
      alphaMaskTextureId: 82,
      alphaTextureChannel: 1,
      baseColorAlpha: 0.85,
      uvTransform: [2, 0, 0, 3, 0.25, 0.5],
      flipY: true,
      cullMode: 'none',
    });
    velFull.dispose();
  });
});

describe('CAP-P0-8: createCloudKernelFeature lazy MSAA depth shader registration', () => {
  it('registers zero texture_depth_multisampled_2d shaders eagerly when supportsMsaaDepth is false', () => {
    const mockAssets = createMockKernelAssets();
    const historyPool = new TemporalHistoryPool(mockAssets.assets);
    const created = createCloudKernelFeature(mockAssets.assets, {
      historyPool,
      hdrFormat: 'rgba8unorm',
      supportsMsaaDepth: false,
    }).unwrap();

    created.setLayer({
      kind: 'cloud',
      altitude: 1000,
      thickness: 400,
      coverage: 0.5,
      density: 0.05,
      medium: 'procedural',
    } as never);

    expect(mockAssets.registeredShaders.length).toBeGreaterThan(0);
    expect(
      mockAssets.registeredShaders.some((s) => s.code.includes('texture_depth_multisampled_2d')),
    ).toBe(false);

    created.dispose();
    historyPool.dispose();
  });
});
