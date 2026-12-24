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
  Materials,
  type MeshId,
  ok,
  type ShaderProgramId,
  TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, GpuTextureAsset, TextureGeneratorAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { EcsAssetSync } from '../../bridge/asset-bridge';
import { EcsSceneBridge as EcsSceneSource } from '../../bridge/ecs-scene-bridge';
import { createCloudKernelFeature } from '../../cloud/kernel-feature';
import { MeshFilter, MeshRenderer } from '../../components/index';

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
      let v = saturate(volumeValue(vec3<u32>(x, gid.y, gid.z), extent));
      word = word | (u32(round(v * 255.0)) << (lane * 8u));
    }
  }
  generatorVolume[(gid.z * extent.y + gid.y) * wordsPerRow + gid.x] = word;
}
`;

const VOLUME_RGBA8_GENERATOR_WGSL = `
@group(0) @binding(0) var<storage, read_write> generatorVolume: array<u32>;
@group(0) @binding(1) var<uniform> generatorExtent: vec4<u32>;

fn volumeValue(coord: vec3<u32>, extent: vec3<u32>) -> vec4<f32> {
  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / vec3<f32>(extent);
  return vec4<f32>(uvw, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn cs_generator_volume(@builtin(global_invocation_id) gid: vec3<u32>) {
  let extent = generatorExtent.xyz;
  let wordsPerRow = generatorExtent.w;
  if (gid.x >= extent.x || gid.y >= extent.y || gid.z >= extent.z) { return; }
  let v = saturate(volumeValue(gid, extent));
  let q = vec4<u32>(round(v * 255.0));
  generatorVolume[(gid.z * extent.y + gid.y) * wordsPerRow + gid.x] =
    q.r | (q.g << 8u) | (q.b << 16u) | (q.a << 24u);
}
`;

function createWorldWithVolumeGenerator(format: 'r8unorm' | 'rgba8unorm' = 'r8unorm') {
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
        format,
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
          hash: `wave-a-vol-${format}-v1`,
          wgsl: format === 'rgba8unorm' ? VOLUME_RGBA8_GENERATOR_WGSL : VOLUME_GENERATOR_WGSL,
        },
      ],
    },
  };
  const gpuTex: GpuTextureAsset = {
    kind: 'gpu-texture',
    shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
    format,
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

  it('selects RGBA8 unpack and RGBA8 raster slice fallback for 3D rgba8unorm compute-volume targets', () => {
    for (const supportsCompute of [true, false]) {
      const mockAssets = createMockKernelAssets();
      const { source } = createStubSceneSource();
      const mockRenderer = {
        kernel: { assets: mockAssets.assets },
        supportsCompute,
        supportsScene4Bgl: supportsCompute,
        createSceneSource: () => ok(source),
        registerExternalTexture: vi.fn(),
        unregisterExternalTexture: vi.fn(() => true),
        registerFeature: vi.fn(() => ok(undefined)),
        unregisterFeature: vi.fn(() => true),
      } as unknown as KernelStandardSceneRenderer;

      const ecsSource = EcsSceneSource.create(mockRenderer).unwrap();
      const { world } = createWorldWithVolumeGenerator('rgba8unorm');
      ecsSource.sync(world).unwrap();
      ecsSource.prepareTextureBakes();

      if (supportsCompute) {
        const unpack = mockAssets.registeredShaders.find((s) => s.label?.endsWith('.unpack'));
        expect(unpack?.code).toContain('>> 24u');
      } else {
        const fallback = mockAssets.registeredShaders.find((s) =>
          s.label?.endsWith('.raster-fallback'),
        );
        expect(fallback?.code).toContain(
          'return saturate(volumeValue(vec3<u32>(x, y, u_slice.slice), u_slice.extent));',
        );
      }
      ecsSource.dispose();
    }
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

    const premulBlend = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    } as const;
    // 2 = 'premultiplied' WITH PREMULTIPLIED_BLEND: keeps straight baseColor (does not unpremultiply!) + sets premultipliedAlpha & blendMode.
    const premulBlended = assets
      .create(
        Materials.standard({
          baseColor: [0.5, 0.25, 0.1, 0.5],
          alphaMode: 'premultiplied',
          renderState: { blend: premulBlend, depthWriteEnabled: false },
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
          renderState: { blend: premulBlend, depthWriteEnabled: false },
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

describe('Asset bridge under fixed snapshot pressure', () => {
  it('uploads the mesh and full texture and binds the material without pinning its closure', () => {
    const assets = new AssetRegistry({ limits: { maxBytes: 30 * 1024 } });
    const world = new World({ assets });
    const data = new Uint8Array(64 * 64 * 4).fill(173);
    const texture = assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
        format: 'rgba8unorm-srgb',
        data,
        colorSpace: 'srgb',
        mips: { kind: 'generate' },
      })
      .unwrap();
    const material = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: texture }))
      .unwrap();
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    for (const handle of [material, texture]) {
      expect(assets.snapshot(handle)).toMatchObject({
        ok: false,
        error: { code: 'asset-budget-exceeded' },
      });
    }
    const { source, materials } = createStubSceneSource();
    const upload = vi.spyOn(source, 'ensureTexture');
    const geometry = vi.spyOn(source, 'ensureMesh');
    const sync = new EcsAssetSync(source);
    sync.ensureMesh(world, mesh);
    expect(geometry).toHaveBeenCalledTimes(1);
    expect(sync.ensureMaterial(world, material)).toBe(true);
    expect(materials.get(Number(material))?.baseColorTextureKey).toBe(Number(texture));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]?.[0]).toMatchObject({ width: 64, height: 64, data, srgb: true });
    sync.clear();

    for (let i = 0; i < 3; i++) {
      world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
    }
    const scene = new EcsSceneSource(source);
    scene.sync(world).unwrap();
    expect(scene.lastSyncStats.upserts).toBe(3);
    scene.sync(world).unwrap();
    expect(upload).toHaveBeenCalledTimes(2);
    const pixel = Uint8Array.of(9, 8, 7, 6);
    assets
      .writeRange(texture, {
        origin: { x: 0, y: 0 },
        size: { width: 1, height: 1 },
        data: pixel,
      })
      .unwrap();
    scene.sync(world).unwrap();
    expect(upload).toHaveBeenCalledTimes(3);
    expect(upload.mock.calls[1]?.[0].data).toEqual(data);
    const changed = data.slice();
    changed.set(pixel);
    expect(upload.mock.calls[2]?.[0].data).toEqual(changed);
    expect(materials.get(Number(material))?.baseColorTextureKey).toBe(Number(texture));
    expect(assets.snapshot(material)).toMatchObject({
      ok: false,
      error: { code: 'asset-budget-exceeded' },
    });
    scene.dispose();
  });
});
