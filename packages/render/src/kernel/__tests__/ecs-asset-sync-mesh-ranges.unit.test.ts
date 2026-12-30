// Verifies end-to-end range delta propagation from AssetRegistry.writeRange through
// EcsAssetSync / EcsSceneSource to GPU buffer upload, including fallback conditions,
// Worker publication boundary bytes, two entities sharing one procedural mesh, and retirement.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder, packMeshTangentFrame32 } from '@forgeax/engine-geometry';
import type {
  BufferId,
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
  KernelStandardMeshInput,
  KernelStandardSceneRenderer,
  KernelSurfaceMaterialInput,
  SkinVelBufferApi,
} from '@forgeax/engine-render-kernel';
import { kernelErr, Materials } from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type Asset, type MeshAsset, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { publishAssetPatch } from '../../../../runtime/src/publication/asset-patch';
import { buildKernelVerticesFromMeshAsset, EcsAssetSync } from '../../bridge/asset-bridge';
import { EcsSceneBridge as EcsSceneSource } from '../../bridge/ecs-scene-bridge';
import { Instances, MeshFilter, MeshRenderer } from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';

function buildGridMesh(
  cols: number,
  rows: number,
  withColor = false,
  withUv1 = false,
  withUv2 = false,
): MeshAsset {
  const count = cols * rows;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const tangent = new Float32Array(count * 4);
  const color = withColor ? new Float32Array(count * 4) : undefined;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      position[i * 3] = c / Math.max(1, cols - 1);
      position[i * 3 + 1] = r / Math.max(1, rows - 1);
      position[i * 3 + 2] = 0;
      normal[i * 3] = 0;
      normal[i * 3 + 1] = 0;
      normal[i * 3 + 2] = 1;
      uv[i * 2] = c / Math.max(1, cols - 1);
      uv[i * 2 + 1] = r / Math.max(1, rows - 1);
      tangent[i * 4] = 1;
      tangent[i * 4 + 1] = 0;
      tangent[i * 4 + 2] = 0;
      tangent[i * 4 + 3] = 1;
      if (color !== undefined) {
        color[i * 4] = 1;
        color[i * 4 + 1] = 0.5;
        color[i * 4 + 2] = 0.25;
        color[i * 4 + 3] = 1;
      }
    }
  }
  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      indices.push(a, a + 1, a + cols + 1, a, a + cols + 1, a + cols);
    }
  }
  const indexArray = count > 65535 ? Uint32Array.from(indices) : Uint16Array.from(indices);
  return createMeshBuilder({
    attributes: {
      position,
      normal,
      uv,
      tangent,
      ...(withUv1 ? { uv1: uv.slice() } : {}),
      ...(withUv2 ? { uv2: new Float32Array(count * 2).fill(0.375) } : {}),
      ...(color === undefined ? {} : { color }),
    },
    indices: indexArray,
  })
    .build()
    .unwrap();
}

interface RecordingGpuMesh {
  vertexCount: number;
  vb: Uint8Array;
  ib: Uint8Array | undefined;
  boundsMin: readonly number[] | undefined;
  boundsMax: readonly number[] | undefined;
}

function createRecordingSceneSource(
  options: {
    readonly supportsSplitVertexStreams?: boolean;
    readonly supportsVertexRange?: boolean;
    readonly supportsIndexUpdate?: boolean;
  } = {},
) {
  const split = options.supportsSplitVertexStreams !== false;
  const meshes = new Map<string | number, RecordingGpuMesh>();
  const materials = new Set<string | number>();
  const ensureMeshCalls: { key: string | number; vbBytes: number; ibBytes: number }[] = [];
  const removeMeshCalls: (string | number)[] = [];
  const vertexFullCalls: { key: string | number; bytes: number }[] = [];
  const vertexRangeCalls: { key: string | number; byteOffset: number; byteLength: number }[] = [];
  const indexRangeCalls: { key: string | number; byteOffset: number; byteLength: number }[] = [];
  const upsertsPerSync: number[][] = [];
  const meshKeysPerSync: (string | number)[][] = [];
  let rejectUpdates = false;

  const source: Record<string, unknown> = {
    namespace: 'mesh-range-test',
    scopeKey: (key: number | string) => `mesh-range-test:${key}`,
    getObjectCullMode: () => undefined,
    getObjectByObjectId: () => undefined,
    supportsScene4Bgl: true,
    supportsSplitVertexStreams: split,
    registerCustomShader: () => ok(1 as never),
    updateMaterialExtraParams: () => true,
    ensureTexture: () => ok(1 as never),
    ensureSampler: () => ok(1 as never),
    ensureMesh: (input: KernelStandardMeshInput) => {
      const verts =
        split && input.splitVertexData !== undefined ? input.splitVertexData : input.vertices;
      const vb = new Uint8Array(verts.buffer, verts.byteOffset, verts.byteLength).slice();
      const ib =
        input.indices !== undefined
          ? new Uint8Array(
              input.indices.buffer,
              input.indices.byteOffset,
              input.indices.byteLength,
            ).slice()
          : undefined;
      meshes.set(input.key, {
        vertexCount: input.vertexCount ?? input.vertices.length / 12,
        vb,
        ib,
        boundsMin: input.boundsMin,
        boundsMax: input.boundsMax,
      });
      ensureMeshCalls.push({
        key: input.key,
        vbBytes: vb.byteLength,
        ibBytes: ib?.byteLength ?? 0,
      });
      return ok(1 as never);
    },
    removeMesh: (key: string | number) => {
      meshes.delete(key);
      removeMeshCalls.push(key);
    },
    updateMeshVertices: (
      key: string | number,
      vertices: Float32Array,
      bounds?: { readonly boundsMin: readonly number[]; readonly boundsMax: readonly number[] },
    ) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined) return ok(false);
      const src = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
      if (src.byteLength !== rec.vb.byteLength) return ok(false);
      rec.vb.set(src, 0);
      if (bounds !== undefined) {
        rec.boundsMin = bounds.boundsMin;
        rec.boundsMax = bounds.boundsMax;
      }
      vertexFullCalls.push({ key, bytes: src.byteLength });
      return ok(true);
    },
    setMeshBounds: (
      key: string | number,
      boundsMin: readonly number[],
      boundsMax: readonly number[],
    ) => {
      const rec = meshes.get(key);
      if (rec !== undefined) {
        rec.boundsMin = boundsMin;
        rec.boundsMax = boundsMax;
      }
    },
    ensureMaterial: (input: KernelSurfaceMaterialInput) => {
      materials.add(input.key);
      return ok(1 as never);
    },
    removeMaterial: (key: string | number) => {
      materials.delete(key);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      upsertsPerSync.push((input.upserts ?? []).map((u) => u.entityId));
      meshKeysPerSync.push((input.upserts ?? []).map((u) => u.meshKey));
      return ok({
        hasTransparent: false,
        upserts: input.upserts?.length ?? 0,
        dirtyTransforms: input.dirtyTransformCount ?? 0,
        removed: input.removedEntityIds?.length ?? 0,
      });
    },
    dispose: () => {},
  };

  if (options.supportsVertexRange === true) {
    source.updateMeshVertexRange = (
      key: string | number,
      byteOffset: number,
      bytes: Uint8Array,
      bounds?: { readonly boundsMin: readonly number[]; readonly boundsMax: readonly number[] },
    ) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined) return ok(false);
      if (byteOffset < 0 || byteOffset + bytes.byteLength > rec.vb.byteLength) return ok(false);
      rec.vb.set(bytes, byteOffset);
      if (bounds !== undefined) {
        rec.boundsMin = bounds.boundsMin;
        rec.boundsMax = bounds.boundsMax;
      }
      vertexRangeCalls.push({ key, byteOffset, byteLength: bytes.byteLength });
      return ok(true);
    };
  }

  if (options.supportsIndexUpdate === true) {
    source.updateMeshIndices = (key: string | number, indexBytes: Uint8Array, byteOffset = 0) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined || rec.ib === undefined) return ok(false);
      const copyLen = Math.min(indexBytes.byteLength, rec.ib.byteLength - byteOffset);
      if (byteOffset < 0 || copyLen < 0) return ok(false);
      rec.ib.set(indexBytes.subarray(0, copyLen), byteOffset);
      indexRangeCalls.push({ key, byteOffset, byteLength: indexBytes.byteLength });
      return ok(true);
    };
  }

  return {
    source: source as unknown as KernelSceneSource,
    meshes,
    ensureMeshCalls,
    removeMeshCalls,
    vertexFullCalls,
    vertexRangeCalls,
    indexRangeCalls,
    upsertsPerSync,
    meshKeysPerSync,
    setRejectUpdates(flag: boolean) {
      rejectUpdates = flag;
    },
  };
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createTwoEntityScene(
  mesh: MeshAsset,
  sourceOptions?: Parameters<typeof createRecordingSceneSource>[0],
) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  for (const c of [Transform, GlobalTransform, MeshFilter, MeshRenderer])
    world.components.register(c);
  const meshHandle = assets.createOwned(mesh).unwrap();
  const materialHandle = assets
    .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] }))
    .unwrap();
  const entityA = world
    .spawn(
      { component: Transform, data: {} },
      { component: GlobalTransform, data: { world: IDENTITY } },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [materialHandle] } },
    )
    .unwrap();
  const entityB = world
    .spawn(
      { component: Transform, data: {} },
      { component: GlobalTransform, data: { world: IDENTITY } },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [materialHandle] } },
    )
    .unwrap();
  const rec = createRecordingSceneSource(sourceOptions);
  const ecsSource = EcsSceneSource.create({
    createSceneSource: () => ok(rec.source),
  } as unknown as KernelStandardSceneRenderer).unwrap();
  return { assets, world, meshHandle, materialHandle, entityA, entityB, ecsSource, rec };
}

function colorSurface() {
  return Materials.standard({
    surfaceWgsl:
      'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { return default_surface_data(input); }',
  });
}

function residentVelocityMesh(rec: ReturnType<typeof createRecordingSceneSource>) {
  return (scopedKey: number | string) => {
    const index = rec.ensureMeshCalls.findIndex(
      ({ key }) => rec.source.scopeKey(key) === scopedKey && rec.meshes.has(key),
    );
    const upload = rec.ensureMeshCalls[index];
    const resident = upload && rec.meshes.get(upload.key);
    return (
      upload &&
      resident && {
        meshId: index + 1,
        vertexCount: resident.vertexCount,
        indexCount: upload.ibBytes / 2,
        isUint32Index: false,
        hasSplitStreams: true,
        vertexStrideBytes: 48,
      }
    );
  };
}

describe('static color layout admission', () => {
  it('keeps the first resident position stream for instance velocity through motion and material changes', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const scene = new EcsSceneSource(rec.source);
    const mesh = assets.createOwned(buildGridMesh(10, 10, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const ordinary = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const transforms = Float32Array.of(...IDENTITY, ...IDENTITY);
    transforms[28] = 5;
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Instances, data: { transforms } },
      )
      .unwrap();
    let pairs: Float32Array | undefined;
    const buffers: SkinVelBufferApi = {
      createBuffer(_, bytes) {
        if (bytes) pairs = new Float32Array(bytes.slice().buffer);
        return ok(1 as BufferId);
      },
      writeBuffer(_, __, bytes) {
        pairs = new Float32Array(bytes.slice().buffer);
        return ok(undefined);
      },
      destroyBuffer: () => ok(undefined),
    };
    const frame = (x: number, previous: number, submitted = true) => {
      transforms[12] = x;
      world.set(entity, Instances, { transforms: transforms.slice() }).unwrap();
      scene.sync(world).unwrap();
      const draws = scene.collectVelocityDraws(residentVelocityMesh(rec), buffers);
      expect(draws).toMatchObject([{ meshId: 1, instanceCount: 2, indexCount: 486 }]);
      expect(draws[0]?.vertexStrideBytes).toBeUndefined();
      expect([pairs?.[12], pairs?.[28], pairs?.[44], pairs?.[60]]).toEqual([x, previous, 5, 5]);
      scene.notifyFrameReceipt(submitted ? 'ready' : 'skipped');
      return draws[0]?.writeVelocity;
    };
    frame(2, 2);
    expect(frame(2, 2)).toBe(false);
    expect(rec.ensureMeshCalls).toHaveLength(1);
    world.set(entity, MeshRenderer, { materials: [ordinary] }).unwrap();
    expect(frame(6, 2)).toBe(true);
    expect(rec.meshKeysPerSync.at(-1)).toContain(Number(mesh));
    frame(9, 6, false);
    world.set(entity, MeshRenderer, { materials: [mat] }).unwrap();
    expect(frame(2, 6)).toBe(true);
    expect(frame(2, 2)).toBe(false);
    expect(rec.ensureMeshCalls).toHaveLength(2);
    assets.dispose();
  });
  it.each([
    'cold',
    'hidden',
    'handles',
  ])('uploads just the drawn layout across %s and activation', (mode) => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const scene = new EcsSceneSource(rec.source);
    scene.sync(world).unwrap();
    const mesh = assets.createOwned(buildGridMesh(10, 10, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const sync = scene.assets;
    if (!sync) throw new Error('Missing asset bridge');
    if (mode === 'handles') expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Visibility, data: { state: VisibilityStateValue.hidden } },
      )
      .unwrap();
    scene.sync(world).unwrap();
    if (mode === 'hidden') expect(scene.prepareEntityResources(world, entity)).toBe(true);
    expect(rec.ensureMeshCalls).toHaveLength(mode === 'cold' ? 0 : 1);
    world.set(entity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
    scene.sync(world).unwrap();
    const key = Number(mesh);
    const drawn = sync.resolveSubmeshMeshKey(world, key, key, Number(mat));
    expect(String(drawn)).toMatch(/^legacyvc:/);
    expect(rec.ensureMeshCalls).toEqual([{ key: drawn, vbBytes: 4800, ibBytes: 972 }]);
    expect(rec.meshKeysPerSync.at(-1)).toEqual([drawn]);
    const [velocity] = scene.collectVelocityDraws(residentVelocityMesh(rec));
    expect(scene.scopeMeshKey(key)).toBe(rec.source.scopeKey(drawn));
    expect(velocity).toMatchObject({ meshId: 1, indexCount: 486, vertexCount: 100 });
    expect(rec.meshes.has(key)).toBe(false);
    const ordinary = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    world.set(entity, MeshRenderer, { materials: [ordinary] }).unwrap();
    scene.sync(world).unwrap();
    expect(rec.meshes.get(key)?.vb.byteLength).toBe(6400);
    expect(rec.meshKeysPerSync.at(-1)).toEqual([key]);
    expect(scene.scopeMeshKey(key)).toBe(rec.source.scopeKey(key));
    expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    expect(rec.ensureMeshCalls).toHaveLength(2);
    expect(rec.removeMeshCalls).toEqual([]);
    assets.dispose();
  });

  it('uses the resident color stream UVs before and after adding an ordinary draw', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(3, 3, true, false, true)).unwrap();
    const mat = assets
      .createOwned(
        Materials.standard({
          surfaceWgsl:
            'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { var s = default_surface_data(input); s.baseColor = vec3f(input.uv2, input.vertexColor.r); return s; }',
        }),
      )
      .unwrap();
    try {
      expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
      const first = sync.ensureMeshCompatibleMaterial(Number(mat), Number(mesh));
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(first).toMatch(/:uv4/);
      sync.ensureMesh(world, mesh);
      expect(sync.ensureMeshCompatibleMaterial(Number(mat), Number(mesh))).toBe(first);
      expect(rec.ensureMeshCalls).toHaveLength(2);
    } finally {
      assets.dispose();
    }
  });

  it('does not publish a UV2 variant with the fallback G-buffer after a registration refusal', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(3, 3, true, false, true)).unwrap();
    const mat = assets
      .createOwned(
        Materials.standard({
          surfaceWgsl:
            'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { var s = default_surface_data(input); s.baseColor = vec3f(input.uv2, input.vertexColor.r); return s; }',
        }),
      )
      .unwrap();
    try {
      sync.ensureMesh(world, mesh);
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      const register = rec.source.registerCustomShader.bind(rec.source);
      let attempts = 0;
      vi.spyOn(rec.source, 'registerCustomShader').mockImplementation((key, ...args) => {
        if (String(key).endsWith('|uv:4:gbuf') && ++attempts === 1)
          return kernelErr('kernel-handle-invalid', 'registerCustomShader', 'program', 'busy');
        return register(key, ...args);
      });
      const put = vi.spyOn(rec.source, 'ensureMaterial');
      const variant = () => sync.ensureMeshCompatibleMaterial(Number(mat), Number(mesh));
      expect(variant()).toBe(0);
      expect(put).not.toHaveBeenCalled();
      expect(variant()).toMatch(/:uv4/);
      expect(put.mock.calls[0]?.[0].customDeferredGbufferShaderKey).toMatch(/\|uv:4:gbuf$/);
      expect(attempts).toBe(2);
    } finally {
      assets.dispose();
    }
  });

  it('keeps the accepted UV and scrolling state until all replacement passes are ready', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(3, 3, false, true)).unwrap();
    const tex = assets
      .createOwned({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(4).fill(255),
      })
      .unwrap();
    const mat = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const key = Number(mat);
    const layout = () => sync.resolveSubmeshMeshKey(world, Number(mesh), Number(mesh), key, true);
    try {
      sync.ensureMesh(world, mesh);
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      const next = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: {
          texture: tex,
          coordinates: { set: 1, transform: { scroll: [0.2, 0] } },
        },
      });
      if (next.parent !== undefined || !next.passes?.[0]) throw new Error('missing pass');
      const pass = next.passes[0];
      assets.replace(mat, { ...next, passes: [pass, { ...pass, name: 'outline' }] }).unwrap();
      const put = vi
        .spyOn(rec.source, 'ensureMaterial')
        .mockReturnValueOnce(kernelErr('kernel-handle-invalid', 'ensureMaterial', 'pass', 'busy'));
      sync.syncTrackedRevisions(world, 1);
      expect(put.mock.calls.map(([m]) => m.key)).toEqual([`matpass:${key}:1`]);
      expect(layout()).toBe(Number(mesh));
      sync.syncTrackedRevisions(world, 2);
      expect(sync.getExtraPassMaterialKeys(key)).toHaveLength(1);
      expect(layout()).not.toBe(Number(mesh));
      expect(put.mock.calls.some(([m]) => m.key === key && m.uvTransform !== undefined)).toBe(true);
    } finally {
      assets.dispose();
    }
  });

  it('retries a refused mirror variant and restores the base after partial parameter writes', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mat = assets
      .createOwned(
        Materials.standard({
          surfaceWgsl:
            'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { var s = default_surface_data(input); s.roughness = input.frameTime; return s; }',
        }),
      )
      .unwrap();
    const key = Number(mat);
    const mirror = () => sync.ensureMeshCompatibleMaterial(key, 1, false, true);
    const refusal = () => kernelErr('kernel-handle-invalid', 'ensureMaterial', 'material', 'busy');
    try {
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      const put = vi.spyOn(rec.source, 'ensureMaterial');
      put.mockReturnValueOnce(refusal());
      expect(mirror()).toBe(0);
      expect(sync.consumeReplacedMaterialKeys()?.has(key)).toBe(true);
      const vk = mirror();
      expect(vk).toMatch(/:mr1/);
      const update = vi
        .spyOn(rec.source, 'updateMaterialExtraParams')
        .mockImplementation((k) => k === key);
      put.mockReturnValueOnce(refusal());
      sync.syncTrackedRevisions(world, 0.5);
      expect(update.mock.calls.map(([k]) => k)).toEqual([key, vk]);
      const partial = update.mock.calls[0]?.[1];
      update.mockClear();
      update.mockReturnValue(true);
      sync.syncTrackedRevisions(world, 0);
      expect(update.mock.calls.map(([k]) => k)).toEqual([key, vk]);
      const restored = update.mock.calls[0]?.[1];
      expect(restored).toEqual(update.mock.calls[1]?.[1]);
      expect(restored).not.toEqual(partial);
      expect(
        Array.from(restored ?? [])
          .map((a, i) => Number(partial?.[i]) - a)
          .filter(Boolean),
      ).toEqual([0.5]);
    } finally {
      assets.dispose();
    }
  });

  it('retries a rejected additional forward pass without retiring the last complete pass set', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const build = (name: string) => {
      const base = Materials.unlit([1, 1, 1, 1]);
      if (base.parent !== undefined || !base.passes?.[0]) throw new Error('missing pass');
      return { ...base, passes: [base.passes[0], { ...base.passes[0], name }] as const };
    };
    const mat = assets.createOwned(build('outline')).unwrap();
    const key = Number(mat);
    try {
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      const old = sync.getExtraPassMaterialKeys(key);
      expect(old).toHaveLength(1);
      const remove = vi.spyOn(rec.source, 'removeMaterial');
      const orig = rec.source.ensureMaterial.bind(rec.source);
      let refused = 0;
      vi.spyOn(rec.source, 'ensureMaterial').mockImplementation((input) => {
        if (String(input.key).startsWith('matpass:') && !refused++) {
          return kernelErr('kernel-handle-invalid', 'ensureMaterial', 'pass', 'busy');
        }
        return orig(input);
      });
      assets.replace(mat, build('glow')).unwrap();
      sync.syncTrackedRevisions(world);
      expect(sync.getExtraPassMaterialKeys(key)).toEqual(old);
      expect(remove).not.toHaveBeenCalledWith(old?.[0]);
      expect(sync.consumeReplacedMaterialKeys()).toBeUndefined();
      sync.syncTrackedRevisions(world);
      expect(refused).toBe(2);
      expect(sync.consumeReplacedMaterialKeys()?.has(key)).toBe(true);
      expect(sync.getExtraPassMaterialKeys(key)).toHaveLength(1);
      sync.syncTrackedRevisions(world);
      expect(refused).toBe(2);
    } finally {
      assets.dispose();
    }
  });

  it('readmits a replaced surface with the same module and retries rejected material writes', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const surface = (mask: boolean, transmission: boolean, weight: number) =>
      Materials.standard({
        surfaceWgsl:
          'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { return default_surface_data(input); }',
        parameters: [{ name: 'weight', type: 'f32' }],
        values: { weight },
        alphaClip: mask,
        staticSwitches: { diffuseTransmission: transmission },
        renderState: { cullMode: 'none' },
      });
    const mat = assets.createOwned(surface(false, false, 0.125)).unwrap();
    const put = vi.spyOn(rec.source, 'ensureMaterial');
    const latest = () => put.mock.calls.at(-1)?.[0];
    try {
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      const opaque = latest();
      expect(opaque?.extraParams).toBeDefined();
      assets.replace(mat, surface(true, false, 0.25)).unwrap();
      sync.syncTrackedRevisions(world);
      const masked = latest();
      expect(masked?.customShaderKey).not.toBe(opaque?.customShaderKey);
      assets.replace(mat, surface(true, true, 0.5)).unwrap();
      sync.syncTrackedRevisions(world);
      const thin = latest();
      expect(thin?.customShaderKey).not.toBe(masked?.customShaderKey);
      assets.replace(mat, surface(true, true, 0.75)).unwrap();
      const deny = vi.spyOn(rec.source, 'updateMaterialExtraParams').mockReturnValue(false);
      put.mockClear();
      put.mockReturnValueOnce(
        kernelErr('kernel-handle-invalid', 'ensureMaterial', 'material', 'busy'),
      );
      sync.syncTrackedRevisions(world);
      expect(put).toHaveBeenCalledTimes(1);
      sync.syncTrackedRevisions(world);
      expect(put).toHaveBeenCalledTimes(2);
      expect(latest()?.extraParams).toContain(0.75);
      sync.syncTrackedRevisions(world);
      expect(put).toHaveBeenCalledTimes(2);
      deny.mockRestore();
    } finally {
      put.mockRestore();
      assets.dispose();
    }
  });
  it.each([
    'legacyvc',
    'uv1',
  ])('retries the missing %s companion without a second ECS edit', (layout) => {
    const color = layout === 'legacyvc';
    const { assets, world, ecsSource, rec, entityB } = createTwoEntityScene(
      buildGridMesh(10, 10, color, !color),
    );
    ecsSource.sync(world).unwrap();
    const texture = assets
      .createOwned({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(4).fill(255),
      })
      .unwrap();
    const mat = assets
      .createOwned(
        color
          ? colorSurface()
          : Materials.standard({
              baseColor: [1, 1, 1, 1],
              baseColorTexture: { texture, coordinates: { set: 1 } },
            }),
      )
      .unwrap();
    const attempt = vi
      .spyOn(rec.source, 'ensureMesh')
      .mockReturnValue(kernelErr('kernel-handle-invalid', 'ensureMesh', 'companion', 'busy'));
    world.set(entityB, MeshRenderer, { materials: [mat] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(attempt).toHaveBeenCalled();
    // The sibling using the ordinary layout may be re-emitted on the same mesh.
    const sibling = rec.upsertsPerSync[0]?.[0];
    expect(rec.upsertsPerSync.at(-1)?.filter((id) => id !== sibling)).toEqual([]);
    attempt.mockRestore();
    const calls = rec.meshKeysPerSync.length;
    ecsSource.sync(world).unwrap();
    expect(rec.meshKeysPerSync.length).toBeGreaterThan(calls);
    expect(rec.meshKeysPerSync.at(-1)?.some((k) => String(k).startsWith(`${layout}:`))).toBe(true);
    expect(ecsSource.assets?.getMeshSyncStats().companionFullUploads).toBe(1);
    assets.dispose();
  });

  it('republishes existing rows when preparation wins a revision race and when the surface changes', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const scene = new EcsSceneSource(rec.source);
    const mesh = assets.createOwned(buildGridMesh(10, 10, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    scene.sync(world).unwrap();
    const first = rec.meshKeysPerSync.at(-1)?.[0];
    assets.replace(mesh, buildGridMesh(11, 10, true)).unwrap();
    expect(scene.assets?.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    scene.sync(world).unwrap();
    expect(rec.removeMeshCalls).toEqual([first]);
    const latest = rec.ensureMeshCalls.at(-1)?.key;
    expect(rec.meshKeysPerSync.at(-1)).toEqual([latest]);
    expect(latest).not.toBe(first);
    expect(scene.collectVelocityDraws(residentVelocityMesh(rec))).toMatchObject([
      { meshId: 2, vertexCount: 110 },
    ]);
    assets.replace(mat, Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    scene.sync(world).unwrap();
    expect(rec.meshKeysPerSync.at(-1)).toEqual([Number(mesh)]);
    assets.replace(mat, colorSurface()).unwrap();
    scene.sync(world).unwrap();
    expect(rec.meshKeysPerSync.at(-1)).toEqual([latest]);
    expect(rec.ensureMeshCalls).toHaveLength(3);
    assets.dispose();
  });

  it('keeps both layouts for different slots of the same mesh', () => {
    const grid = buildGridMesh(10, 10, true);
    const first = grid.submeshes[0];
    if (!first) throw new Error('Missing grid section');
    const { assets, world, meshHandle, ecsSource, entityA, entityB, materialHandle, rec } =
      createTwoEntityScene({
        ...grid,
        materialSlots: [{ slotName: 'custom' }, { slotName: 'standard' }],
        submeshes: [
          { ...first, indexCount: 243 },
          { ...first, indexOffset: 243, indexCount: 243, materialSlot: 1 },
        ],
      });
    const mat = assets.createOwned(colorSurface()).unwrap();
    for (const e of [entityA, entityB]) {
      world.set(e, MeshRenderer, { materials: [mat, materialHandle] }).unwrap();
    }
    ecsSource.prepareEntityResources(world, entityA);
    expect(rec.meshes.size).toBe(2);
    ecsSource.sync(world).unwrap();
    expect(rec.ensureMeshCalls).toHaveLength(2);
    expect(rec.meshes.has(Number(meshHandle))).toBe(true);
    const velocity = () => ecsSource.collectVelocityDraws(residentVelocityMesh(rec));
    expect(velocity()).toMatchObject([
      { meshId: 1, indexCount: 486 },
      { meshId: 1, indexCount: 486 },
    ]);
    const masked = assets
      .createOwned(Materials.standard({ alphaCutoff: 0.5, baseColor: [1, 1, 1, 1] }))
      .unwrap();
    for (const e of [entityA, entityB]) {
      world.set(e, MeshRenderer, { materials: [masked, mat] }).unwrap();
    }
    ecsSource.sync(world).unwrap();
    expect(velocity()).toMatchObject([
      { meshId: 1, firstIndex: 243, indexCount: 243 },
      { meshId: 1, firstIndex: 243, indexCount: 243 },
    ]);
    expect(rec.ensureMeshCalls).toHaveLength(2);
    assets.dispose();
  });

  it('refreshes position and index bytes after both deferred and mixed revisions, then retires', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource({
      supportsVertexRange: true,
      supportsIndexUpdate: true,
    });
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(10, 10, true, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const key = Number(mesh);
    const warm = () => sync.prepareMeshForMaterial(world, mesh, mat);
    const draw = () => sync.resolveSubmeshMeshKey(world, key, key, Number(mat));
    expect(warm()).toBe(true);
    const first = draw();
    for (const x of [0.25, 0.75]) {
      const old = draw();
      assets
        .writeRange(mesh, { attribute: 'position', first: 2, values: Float32Array.of(x, 0, 0) })
        .unwrap();
      assets
        .writeRange(mesh, { first: 6, indices: Uint16Array.of(0, x === 0.25 ? 2 : 3, 1) })
        .unwrap();
      sync.syncTrackedRevisions(world);
      expect(warm()).toBe(true);
      const current = draw();
      expect(current).not.toBe(old);
      expect(rec.meshes.has(old)).toBe(false);
      const fresh = createRecordingSceneSource();
      const control = new EcsAssetSync(fresh.source);
      control.ensureMesh(world, mesh);
      control.ensureMaterial(world, mat);
      const eager = control.resolveSubmeshMeshKey(world, key, key, Number(mat));
      expect(rec.meshes.get(current)).toEqual(fresh.meshes.get(eager));
      if (x === 0.25) {
        expect(rec.meshes.has(key)).toBe(false);
        sync.ensureMesh(world, mesh);
      }
      expect(rec.meshes.get(key)).toEqual(fresh.meshes.get(key));
    }
    expect(rec.removeMeshCalls[0]).toBe(first);
    expect(rec.vertexRangeCalls.length).toBeGreaterThan(0);
    expect(rec.indexRangeCalls.length).toBeGreaterThan(0);
    assets.release(mesh).unwrap();
    sync.syncTrackedRevisions(world);
    expect(warm()).toBe(false);
    expect(rec.meshes.size).toBe(0);
    assets.dispose();
  });

  it('keeps the companion when late base preparation fails and succeeds on retry', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(10, 10, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const ordinary = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    const companion = rec.ensureMeshCalls[0]?.key;
    vi.spyOn(rec.source, 'ensureMesh').mockReturnValueOnce(
      kernelErr('kernel-handle-invalid', 'ensureMesh', 'live mesh', 'rejected'),
    );
    expect(sync.prepareMeshForMaterial(world, mesh, ordinary)).toBe(false);
    expect([...rec.meshes.keys()]).toEqual([companion]);
    expect(sync.prepareMeshForMaterial(world, mesh, ordinary)).toBe(true);
    expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    expect([...rec.meshes.keys()]).toEqual([companion, Number(mesh)]);
    expect(rec.removeMeshCalls).toEqual([]);
    expect(sync.getMeshSyncStats()).toMatchObject({ fullUploads: 2, companionFullUploads: 1 });
    assets.dispose();
  });

  it('retries a rejected base draw without publishing a missing key or requiring another ECS edit', () => {
    const { assets, world, ecsSource, rec, meshHandle, materialHandle, entityA, entityB } =
      createTwoEntityScene(buildGridMesh(10, 10, true));
    const mat = assets.createOwned(colorSurface()).unwrap();
    for (const e of [entityA, entityB]) {
      world.set(e, MeshRenderer, { materials: [mat] }).unwrap();
    }
    ecsSource.sync(world).unwrap();
    const companion = rec.ensureMeshCalls[0]?.key;
    const attempt = vi
      .spyOn(rec.source, 'ensureMesh')
      .mockReturnValue(kernelErr('kernel-handle-invalid', 'ensureMesh', 'live mesh', 'rejected'));
    world.set(entityB, MeshRenderer, { materials: [materialHandle] }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(attempt).toHaveBeenCalled();
    expect(rec.meshKeysPerSync.at(-1)).not.toContain(Number(meshHandle));
    expect([...rec.meshes.keys()]).toEqual([companion]);
    attempt.mockRestore();
    ecsSource.sync(world).unwrap();
    expect(rec.meshKeysPerSync.at(-1)).toContain(Number(meshHandle));
    expect([...rec.meshes.keys()]).toEqual([companion, Number(meshHandle)]);
    expect(rec.removeMeshCalls).toEqual([]);
    assets.dispose();
  });

  it('does not retain canceled handles or report rejected uploads as ready', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(10, 10, true)).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const attempt = vi.spyOn(rec.source, 'ensureMesh');
    attempt.mockReturnValueOnce(
      kernelErr('kernel-handle-invalid', 'ensureMesh', 'live mesh', 'rejected'),
    );
    expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(false);
    expect(sync.getMeshSyncStats().fullUploads).toBe(0);
    expect(sync.prepareMeshForMaterial(world, mesh, mat)).toBe(true);
    assets.release(mesh).unwrap();
    sync.syncTrackedRevisions(world);
    expect(rec.removeMeshCalls).toEqual([rec.ensureMeshCalls[0]?.key]);
    expect(rec.meshes.size).toBe(0);
    assets.dispose();
  });
});

describe('EcsAssetSync companion upload accounting', () => {
  it.each([
    { variant: 'legacyvc', split: true },
    { variant: 'uv1', split: true },
    { variant: 'uv1', split: false },
  ])('counts an admitted $variant stream once per revision with split=$split', ({
    variant,
    split,
  }) => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource({
      supportsVertexRange: true,
      supportsSplitVertexStreams: split,
    });
    const sync = new EcsAssetSync(rec.source);
    const color = variant === 'legacyvc';
    const mesh = assets.createOwned(buildGridMesh(10, 10, color, !color)).unwrap();
    const texture = assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(4).fill(255),
      })
      .unwrap();
    const mat = assets
      .create(
        Materials.standard(
          color
            ? {
                alphaClip: true,
                surfaceWgsl:
                  'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { return default_surface_data(input); }',
              }
            : { baseColor: [1, 1, 1, 1], baseColorTexture: { texture, coordinates: { set: 1 } } },
        ),
      )
      .unwrap();
    const key = Number(mesh);
    const resolve = () => sync.resolveSubmeshMeshKey(world, key, key, Number(mat));
    try {
      sync.ensureMesh(world, mesh);
      sync.ensureMaterial(world, mat);
      const base = sync.getMeshSyncStats();
      const baseBytes = 100 * (split ? (color ? 64 : 56) : 48);
      const indexBytes = 9 * 9 * 6 * Uint16Array.BYTES_PER_ELEMENT;
      expect(base).toMatchObject({
        fullUploads: 1,
        companionFullUploads: 0,
        packedVertexBytes: baseBytes,
        uploadedVertexBytes: baseBytes,
        uploadedIndexBytes: indexBytes,
      });
      const attempt = vi.spyOn(rec.source, 'ensureMesh');
      attempt.mockReturnValueOnce(
        kernelErr('kernel-handle-invalid', 'ensureMesh', 'live mesh', 'rejected'),
      );
      expect(resolve()).toBe(key);
      expect(sync.getMeshSyncStats()).toEqual(base);
      attempt.mockRestore();

      const companion = resolve();
      expect(String(companion)).toMatch(new RegExp(`^${variant}:${key}:r`));
      expect(resolve()).toBe(companion);
      expect(rec.ensureMeshCalls).toHaveLength(2);
      const gpu = rec.meshes.get(companion);
      if (!gpu?.ib) throw new Error('Missing companion buffers');
      const vb = gpu.vb.byteLength;
      const ib = gpu.ib.byteLength;
      expect(vb).toBe(100 * (!color && split ? 56 : 48));
      expect(rec.ensureMeshCalls).toEqual([
        { key, vbBytes: baseBytes, ibBytes: indexBytes },
        { key: companion, vbBytes: vb, ibBytes: indexBytes },
      ]);
      expect(sync.getMeshSyncStats()).toMatchObject({
        fullUploads: 2,
        packedVertexBytes: base.packedVertexBytes + vb,
        uploadedVertexBytes: base.uploadedVertexBytes + vb,
        uploadedIndexBytes: base.uploadedIndexBytes + ib,
        companionFullUploads: 1,
        companionPackedVertexBytes: vb,
        companionUploadedVertexBytes: vb,
        companionUploadedIndexBytes: ib,
      });
      sync.resetMeshSyncStats();
      expect(resolve()).toBe(companion);
      expect(sync.getMeshSyncStats()).toMatchObject({
        fullUploads: 0,
        companionFullUploads: 0,
        companionPackedVertexBytes: 0,
        companionUploadedVertexBytes: 0,
        companionUploadedIndexBytes: 0,
      });
      assets
        .writeRange(mesh, { attribute: 'position', first: 2, values: Float32Array.of(0.1, 0.1, 0) })
        .unwrap();
      sync.syncTrackedRevisions(world);
      expect(rec.removeMeshCalls).toEqual([companion]);
      expect(sync.getMeshSyncStats()).toMatchObject({
        incrementalUpdates: 1,
        fullUploads: 0,
        companionFullUploads: 0,
      });
      const next = resolve();
      expect(next).not.toBe(companion);
      expect(rec.meshes.has(next)).toBe(true);
      expect(sync.getMeshSyncStats()).toMatchObject({
        fullUploads: 1,
        companionFullUploads: 1,
        incrementalUpdates: 1,
      });
      assets.release(mesh).unwrap();
      sync.syncTrackedRevisions(world);
      expect(rec.removeMeshCalls).toEqual([companion, key, next]);
      expect(rec.meshes.size).toBe(0);
    } finally {
      assets.dispose();
    }
  });

  it('keeps ordinary uncolored meshes on the original stream', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mesh = assets.createOwned(buildGridMesh(3, 3)).unwrap();
    sync.ensureMesh(world, mesh);
    expect(sync.resolveSubmeshMeshKey(world, Number(mesh), Number(mesh), 0)).toBe(Number(mesh));
    expect(rec.ensureMeshCalls).toHaveLength(1);
    expect(sync.getMeshSyncStats()).toMatchObject({ fullUploads: 1, companionFullUploads: 0 });
    assets.dispose();
  });
});

describe('EcsAssetSync incremental mesh range propagation', () => {
  it('uploads only touched stream byte ranges on single and disjoint edits and stays bit-exact with full packing', () => {
    const mesh = buildGridMesh(20, 20); // 400 vertices (19,200 B VB, 4,332 B IB)
    const { assets, world, meshHandle, ecsSource, rec } = createTwoEntityScene(mesh, {
      supportsSplitVertexStreams: true,
      supportsVertexRange: true,
      supportsIndexUpdate: true,
    });
    try {
      // Frame 1: initial full upload, both sharing entities upserted once.
      ecsSource.sync(world).unwrap();
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.ensureMeshCalls[0]?.vbBytes).toBe(400 * 48);
      const initialUpserts = rec.upsertsPerSync.at(-1) ?? [];
      expect(initialUpserts).toHaveLength(2);
      const [idA, idB] = initialUpserts;
      expect(idA).not.toBe(idB);

      // Frame 2: no-edit frame incurs zero packing, zero uploads, zero entity upserts.
      ecsSource.sync(world).unwrap();
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.vertexFullCalls).toHaveLength(0);
      expect(rec.upsertsPerSync.at(-1)).toEqual([]);

      // Frame 3: single-vertex in-bounds position edit (12 B out of 19,200 B).
      assets
        .writeRange(meshHandle, {
          attribute: 'position',
          first: 10,
          values: Float32Array.of(0.5, 0.5, 0.0),
        })
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 10 * 12, byteLength: 12 },
      ]);
      // Bounds stayed inside [0..1, 0..1, 0..0], so zero entity re-upserts are needed.
      expect(rec.upsertsPerSync.at(-1)).toEqual([]);

      // Frame 4: disjoint multi-region edit (2 positions at v=2..3, 3 positions at v=200..202,
      // and 2 normals at v=50..51) expanding bounds -> updates ONLY Stream 0 (2 ranges) + Stream 1 (1 range)
      // and re-upserts BOTH entities sharing the mesh so their culling AABBs expand.
      rec.vertexRangeCalls.length = 0;
      assets
        .writeRange(meshHandle, [
          {
            attribute: 'position',
            first: 2,
            values: Float32Array.of(0.1, 0.2, 2.5, 0.2, 0.2, 2.5),
          },
          {
            attribute: 'position',
            first: 200,
            values: Float32Array.of(4.0, 0.5, 0.0, 4.1, 0.5, 0.0, 4.2, 0.5, 0.0),
          },
          {
            attribute: 'normal',
            first: 50,
            values: Float32Array.of(0, 1, 0, 1, 0, 0),
          },
        ])
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 2 * 12, byteLength: 2 * 12 },
        { key: Number(meshHandle), byteOffset: 200 * 12, byteLength: 3 * 12 },
        { key: Number(meshHandle), byteOffset: 400 * 12 + 50 * 28, byteLength: 2 * 28 },
      ]);
      // Total uploaded bytes: 24 + 36 + 56 = 116 B vs 19,200 B full VB (0.6%!)
      expect((rec.upsertsPerSync.at(-1) ?? []).slice().sort()).toEqual(
        initialUpserts.slice().sort(),
      );
      expect(ecsSource.getMeshLocalAabb(Number(meshHandle))).toEqual(
        Float32Array.of(0, 0, 0, 4.2, 1, 2.5),
      );

      // Verify GPU vertex buffer matches a fresh full pack bit-for-bit!
      const fresh = buildKernelVerticesFromMeshAsset(assets.read(meshHandle).unwrap(), 'uv', {
        includeSplitStreams: true,
      });
      if (!('splitVertexData' in fresh) || !fresh.splitVertexData)
        throw new Error('Expected split vertex data for range comparison');
      const split = fresh.splitVertexData;
      const expectedBytes = new Uint8Array(split.buffer, split.byteOffset, split.byteLength);
      expect(rec.meshes.get(Number(meshHandle))?.vb).toEqual(expectedBytes);

      // Frame 5: index-only range edit uploads ONLY the 4-byte-aligned index slice and 0 vertex bytes.
      rec.vertexRangeCalls.length = 0;
      assets.writeRange(meshHandle, { first: 6, indices: Uint16Array.of(0, 2, 1) }).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.indexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 12, byteLength: 8 },
      ]);
    } finally {
      ecsSource.dispose();
      assets.dispose();
    }
  });

  it('repacks only touched ranges in place on standard updateMeshVertices sources and coalesces dense edits', () => {
    const mesh = buildGridMesh(16, 16); // 256 vertices = 12,288 B VB
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(mesh).unwrap();
    const rec = createRecordingSceneSource({
      supportsSplitVertexStreams: true,
      supportsVertexRange: false,
      supportsIndexUpdate: false,
    });
    const sync = new EcsAssetSync(rec.source);
    try {
      // Initial upload.
      expect(sync.ensureMesh(world, handle)).toBe(false);
      sync.resetMeshSyncStats();

      // Sparse single-vertex edit: repacks ONLY 12 bytes in Stream 0, reuses GPU VB via updateMeshVertices,
      // ZERO removeMesh and ZERO IB upload!
      assets
        .writeRange(handle, {
          attribute: 'position',
          first: 5,
          values: Float32Array.of(0.5, 0.5, 0),
        })
        .unwrap();
      sync.syncTrackedRevisions(world);
      const sparseStats = sync.getMeshSyncStats();
      expect(sparseStats.incrementalUpdates).toBe(1);
      expect(sparseStats.fullUploads).toBe(0);
      expect(sparseStats.packedVertexBytes).toBe(12);
      expect(sparseStats.uploadedVertexBytes).toBe(256 * 48);
      expect(sparseStats.uploadedIndexBytes).toBe(0);
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.vertexFullCalls).toHaveLength(1);

      // Dense edit (all 256 vertices): stays in place (no removeMesh, no IB upload) and marks dense-edit.
      sync.resetMeshSyncStats();
      const allPos = new Float32Array(256 * 3);
      for (let i = 0; i < 256; i++) {
        allPos[i * 3] = (i % 16) / 15;
        allPos[i * 3 + 1] = Math.floor(i / 16) / 15;
        allPos[i * 3 + 2] = 0.25;
      }
      assets.writeRange(handle, { attribute: 'position', first: 0, values: allPos }).unwrap();
      sync.syncTrackedRevisions(world);
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(sync.getMeshSyncStats().incrementalUpdates).toBe(1);
      expect(sync.getMeshSyncStats().packedVertexBytes).toBe(256 * 12);

      // Index edit when updateMeshIndices is unsupported falls back cleanly to full ensureMesh.
      sync.resetMeshSyncStats();
      assets.writeRange(handle, { first: 0, indices: Uint16Array.of(0, 2, 1) }).unwrap();
      sync.syncTrackedRevisions(world);
      expect(sync.getMeshSyncStats().fullUploads).toBe(1);
      expect(sync.getMeshSyncStats().lastFallbackReason).toBe('index-update-unsupported');
      expect(sync.getMeshSyncStats().companionFullUploads).toBe(0);
      expect(rec.removeMeshCalls).toHaveLength(1);
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('falls back cleanly on topology/layout change, rejected updates (device recovery), atomic invalid edits, and handle release', () => {
    const mesh = buildGridMesh(8, 8);
    const { assets, world, meshHandle, entityA, entityB, ecsSource, rec } = createTwoEntityScene(
      mesh,
      {
        supportsSplitVertexStreams: true,
        supportsVertexRange: true,
        supportsIndexUpdate: true,
      },
    );
    try {
      ecsSource.sync(world).unwrap();
      const beforeVb = rec.meshes.get(Number(meshHandle))?.vb.slice();

      // Failed multi-range edit is strictly atomic: GPU buffer stays at last accepted revision.
      const invalid = assets.writeRange(meshHandle, [
        { attribute: 'position', first: 0, values: Float32Array.of(9, 9, 9) },
        { attribute: 'position', first: 999, values: Float32Array.of(1, 2, 3) },
      ]);
      expect(invalid.ok).toBe(false);
      ecsSource.sync(world).unwrap();
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.meshes.get(Number(meshHandle))?.vb).toEqual(beforeVb);

      // Simulated device recovery / rejected in-place write heals via full ensureMesh.
      rec.setRejectUpdates(true);
      assets
        .writeRange(meshHandle, {
          attribute: 'position',
          first: 1,
          values: Float32Array.of(0.5, 0.5, 1.0),
        })
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(1);
      expect(rec.ensureMeshCalls).toHaveLength(2);
      rec.setRejectUpdates(false);

      // Topology & layout change (different vertex count + added vertex color stream) falls back cleanly.
      const nextMesh = buildGridMesh(10, 10, true);
      assets.replace(meshHandle, nextMesh).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(2);
      expect(rec.ensureMeshCalls).toHaveLength(3);
      expect(rec.ensureMeshCalls[2]?.vbBytes).toBe(100 * 64); // 48B base + 16B color stream

      // Release caller grant while entities still read the mesh: GPU and CPU storage stay alive
      // until the last reader (entityB) retires, then both release cleanly.
      assets.release(meshHandle).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(true);
      world.despawn(entityA);
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(true);
      world.despawn(entityB);
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(false);
      expect(rec.removeMeshCalls).toHaveLength(3);
      expect(
        assets.writeRange(meshHandle, {
          attribute: 'position',
          first: 0,
          values: Float32Array.of(1, 2, 3),
        }).ok,
      ).toBe(false);
    } finally {
      ecsSource.dispose();
      assets.dispose();
    }
  });

  it('measures exact bytes across validation, Worker boundary (publishAssetPatch), packing, and upload on a 10,000-vertex mesh', () => {
    const mesh = buildGridMesh(100, 100); // 10,000 vertices = 480,000 B VB + 117,612 B IB
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(mesh).unwrap();
    const workerObserver = assets.observe().unwrap();
    const rec = createRecordingSceneSource({
      supportsSplitVertexStreams: true,
      supportsVertexRange: true,
      supportsIndexUpdate: true,
    });
    const sync = new EcsAssetSync(rec.source);
    try {
      sync.ensureMesh(world, handle);
      const initialStats = sync.getMeshSyncStats();
      expect(initialStats.uploadedVertexBytes).toBe(480_000);
      expect(initialStats.uploadedIndexBytes).toBe(mesh.indices?.byteLength);
      workerObserver.read().unwrap().accept();

      // Single 1-vertex edit (12 B out of 480,000 B):
      sync.resetMeshSyncStats();
      const t0 = performance.now();
      assets
        .writeRange(handle, {
          attribute: 'position',
          first: 1234,
          values: Float32Array.of(0.5, 0.5, 0.1),
        })
        .unwrap();
      const workerBatch = workerObserver.read().unwrap();
      const firstChange = workerBatch.changes[0];
      if (firstChange === undefined) throw new Error('expected observed mesh range change');
      const patch = publishAssetPatch(assets.read(handle).unwrap() as Asset, firstChange, 1);
      workerBatch.accept();
      sync.syncTrackedRevisions(world);
      const incrementalMs = performance.now() - t0;

      const workerCopiedBytes = patch?.ranges.reduce((sum, r) => sum + r.bytes.byteLength, 0) ?? -1;
      const incStats = sync.getMeshSyncStats();

      // Measure baseline full-mesh repack for comparison:
      const liveAsset = assets.read(handle).unwrap();
      const t1 = performance.now();
      const fullBuilt = buildKernelVerticesFromMeshAsset(liveAsset, 'uv', {
        includeSplitStreams: true,
      });
      const fullPackMs = performance.now() - t1;

      expect(workerCopiedBytes).toBe(12);
      expect(incStats.packedVertexBytes).toBe(12);
      expect(incStats.uploadedVertexBytes).toBe(12);
      expect(incStats.uploadedIndexBytes).toBe(0);
      if (!('splitVertexData' in fullBuilt)) throw new Error('Expected split vertex data');
      expect(fullBuilt.splitVertexData?.byteLength).toBe(480_000);
      expect(incrementalMs).toBeGreaterThanOrEqual(0);
      expect(fullPackMs).toBeGreaterThanOrEqual(0);
    } finally {
      workerObserver.dispose();
      sync.clear();
      assets.dispose();
    }
  });

  it('propagates vertexColors and interleavedVertexColors to custom-shader standard material variants', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const coloredMesh = assets.createOwned(buildGridMesh(3, 3, true)).unwrap();
    const plainMesh = assets.createOwned(buildGridMesh(3, 3, false)).unwrap();
    const flatNormalTex = assets
      .createOwned({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array([128, 128, 255, 255]),
      })
      .unwrap();
    const triplanarMat = assets
      .createOwned(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          normalTexture: flatNormalTex,
          triplanar: { space: 'world', scale: 0.35, sharpness: 4 },
        }),
      )
      .unwrap();
    const dtMat = assets
      .createOwned(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          diffuseTransmission: 0.4,
        }),
      )
      .unwrap();
    try {
      expect(sync.ensureMeshKey(world, coloredMesh)).toBe(Number(coloredMesh));
      expect(sync.ensureMeshKey(world, plainMesh)).toBe(Number(plainMesh));
      expect(sync.ensureMaterial(world, triplanarMat)).toBe(true);
      expect(sync.ensureMaterial(world, dtMat)).toBe(true);

      const put = vi.spyOn(rec.source, 'ensureMaterial');
      const tpKey = Number(triplanarMat);
      const dtKey = Number(dtMat);

      // Plain mesh keeps base custom material without vertexColors.
      expect(sync.ensureMeshCompatibleMaterial(tpKey, Number(plainMesh))).toBe(tpKey);

      // Colored mesh specializes the custom-shader material with vertexColors: true.
      const tpVcKey = sync.ensureMeshCompatibleMaterial(tpKey, Number(coloredMesh));
      expect(tpVcKey).not.toBe(tpKey);
      const tpVcCall = put.mock.calls.find(([m]) => m.key === tpVcKey)?.[0];
      expect(tpVcCall?.customShaderKey).toBeDefined();
      expect(tpVcCall?.vertexColors).toBe(true);
      expect(tpVcCall?.interleavedVertexColors).toBeUndefined();

      // Diffuse transmission (another runtime standard variant) also receives vertexColors: true.
      const dtVcKey = sync.ensureMeshCompatibleMaterial(dtKey, Number(coloredMesh));
      expect(dtVcKey).not.toBe(dtKey);
      const dtVcCall = put.mock.calls.find(([m]) => m.key === dtVcKey)?.[0];
      expect(dtVcCall?.customShaderKey).toBeDefined();
      expect(dtVcCall?.vertexColors).toBe(true);

      // Interleaved dynamic deformed mesh with forceVc gets both vertexColors and interleavedVertexColors.
      const tpDynKey = sync.ensureMeshCompatibleMaterial(tpKey, 'deform:1', true, true, true);
      expect(tpDynKey).not.toBe(tpKey);
      expect(tpDynKey).not.toBe(tpVcKey);
      const tpDynCall = put.mock.calls.find(([m]) => m.key === tpDynKey)?.[0];
      expect(tpDynCall?.vertexColors).toBe(true);
      expect(tpDynCall?.interleavedVertexColors).toBe(true);
      expect(tpDynCall?.frontFace).toBe('cw');

      // Caching: second call returns the same specialized key without re-upserting.
      const callsBefore = put.mock.calls.length;
      expect(sync.ensureMeshCompatibleMaterial(tpKey, Number(coloredMesh))).toBe(tpVcKey);
      expect(put.mock.calls.length).toBe(callsBefore);
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('scopes borrowStored to synchronous uploads, uploads bit-exact legacyvc split streams, and preserves write isolation', () => {
    const mesh = buildGridMesh(16, 16, true);
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(mesh).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const ordinary = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();

    const rec = createRecordingSceneSource({ supportsSplitVertexStreams: true });
    const receivedInputs: KernelStandardMeshInput[] = [];
    const origEnsure = rec.source.ensureMesh as (input: KernelStandardMeshInput) => unknown;
    rec.source.ensureMesh = (input: KernelStandardMeshInput) => {
      receivedInputs.push(input);
      return origEnsure(input);
    };

    const records = runtimeAssets(assets);
    const readSpy = vi.spyOn(records, 'read');
    const borrowSpy = vi.spyOn(records, 'borrowStored');
    const sync = new EcsAssetSync(rec.source);
    try {
      expect(sync.prepareMeshForMaterial(world, handle, mat)).toBe(true);
      expect(borrowSpy).toHaveBeenCalledWith(Number(handle));
      expect(readSpy.mock.calls.filter(([h]) => h === Number(handle))).toHaveLength(0);

      const uploaded = receivedInputs.find((i) => String(i.key).startsWith('legacyvc:'));
      expect(uploaded).toBeDefined();
      expect(uploaded?.vertices.length).toBe(0);
      expect(uploaded?.vertexCount).toBe(256);
      expect(uploaded?.splitVertexData?.byteLength).toBe(256 * 48);

      const legacyPacked = buildKernelVerticesFromMeshAsset(mesh, 'uv', {
        includeSplitStreams: false,
      });
      const legacySplit = new Float32Array(256 * 12);
      for (let i = 0; i < 256; i++) {
        const s = i * 12;
        legacySplit.set(legacyPacked.vertices.subarray(s, s + 3), i * 3);
        legacySplit.set(legacyPacked.vertices.subarray(s + 3, s + 6), 256 * 3 + i * 7);
        legacySplit.set(legacyPacked.vertices.subarray(s + 8, s + 12), 256 * 3 + i * 7 + 3);
        legacySplit.set(legacyPacked.vertices.subarray(s + 6, s + 8), 256 * 10 + i * 2);
      }
      const actualBytes = new Uint8Array(
        (uploaded?.splitVertexData as Float32Array).buffer,
        (uploaded?.splitVertexData as Float32Array).byteOffset,
        (uploaded?.splitVertexData as Float32Array).byteLength,
      );
      const expectedBytes = new Uint8Array(
        legacySplit.buffer,
        legacySplit.byteOffset,
        legacySplit.byteLength,
      );
      expect(Buffer.compare(actualBytes, expectedBytes)).toBe(0);

      // Late transition from companionOnly to base layout re-borrows on demand instead of holding a stale MeshAsset.
      const borrowsBeforeBase = borrowSpy.mock.calls.length;
      expect(sync.prepareMeshForMaterial(world, handle, ordinary)).toBe(true);
      expect(borrowSpy.mock.calls.length).toBeGreaterThan(borrowsBeforeBase);
      expect(readSpy.mock.calls.filter(([h]) => h === Number(handle))).toHaveLength(0);

      // Subsequent in-place writeRange mutation + sync + companion re-resolution observes updated data safely.
      assets
        .writeRange(handle, {
          attribute: 'position',
          first: 1,
          values: Float32Array.of(11.5, -2.25, 7.75),
        })
        .unwrap();
      assets
        .writeRange(handle, {
          attribute: 'color',
          first: 1,
          values: Float32Array.of(0.125, 0.875, 0.5, 0.75),
        })
        .unwrap();
      sync.syncTrackedRevisions(world);
      const updatedVcKey = sync.resolveSubmeshMeshKey(
        world,
        Number(handle),
        Number(handle),
        Number(mat),
      );
      expect(String(updatedVcKey)).not.toBe(String(uploaded?.key));
      const updatedGpu = rec.meshes.get(updatedVcKey);
      expect(updatedGpu).toBeDefined();
      const updatedF32 = new Float32Array(
        (updatedGpu?.vb as Uint8Array).buffer,
        (updatedGpu?.vb as Uint8Array).byteOffset,
        (updatedGpu?.vb as Uint8Array).byteLength / 4,
      );
      expect(Array.from(updatedF32.slice(3, 6))).toEqual([11.5, -2.25, 7.75]);
      const ntOff = 256 * 3 + 7;
      expect(Array.from(updatedF32.slice(ntOff + 3, ntOff + 7))).toEqual([0.125, 0.875, 0.5, 3.75]);
    } finally {
      readSpy.mockRestore();
      borrowSpy.mockRestore();
      sync.clear();
    }

    // Write-isolation check on non-split canonical-12 mesh: incremental writeRange updates GPU cleanly.
    const plain = buildGridMesh(4, 4, false);
    const plainHandle = assets.createOwned(plain).unwrap();
    const recNoSplit = createRecordingSceneSource({
      supportsSplitVertexStreams: false,
      supportsVertexRange: true,
    });
    const syncNoSplit = new EcsAssetSync(recNoSplit.source);
    try {
      syncNoSplit.ensureMesh(world, plainHandle);
      assets
        .writeRange(plainHandle, {
          attribute: 'position',
          first: 2,
          values: Float32Array.of(9.5, -4.25, 1.75),
        })
        .unwrap();
      syncNoSplit.syncTrackedRevisions(world);
      const gpuMesh = recNoSplit.meshes.get(Number(plainHandle));
      const gpuF32 = new Float32Array(
        (gpuMesh?.vb as Uint8Array).buffer,
        (gpuMesh?.vb as Uint8Array).byteOffset,
        (gpuMesh?.vb as Uint8Array).byteLength / 4,
      );
      expect([gpuF32[24], gpuF32[25], gpuF32[26]]).toEqual([9.5, -4.25, 1.75]);
    } finally {
      syncNoSplit.clear();
      assets.dispose();
    }
  });

  it('clones borrowed LOD metadata and AABB instead of retaining borrowed MeshAsset references across frames', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const lod1Handle = assets.createOwned(buildGridMesh(2, 2, false)).unwrap();
    const lodGuid = new Uint8Array(16);
    for (let i = 0; i < 16; i++) lodGuid[i] = i + 1;
    const rootMesh: MeshAsset = {
      ...buildGridMesh(3, 3, true),
      lods: [{ mesh: lod1Handle, screenSize: 0.25 }],
    };
    const rootHandle = assets.createOwned(rootMesh).unwrap();
    const rec = createRecordingSceneSource({ supportsSplitVertexStreams: true });
    const sync = new EcsAssetSync(rec.source);
    try {
      sync.ensureMesh(world, rootHandle);
      // Borrowed MeshAsset stored in registry must NOT be aliased by meshMeta.aabbs or meshMeta.lods.
      const stored = runtimeAssets(assets).borrowStored<MeshAsset>(Number(rootHandle)).unwrap();
      const retainedAabb = sync.getMeshLocalAabb(Number(rootHandle));
      expect(retainedAabb).toBeDefined();
      if (stored.aabb !== undefined) {
        expect(retainedAabb?.buffer).not.toBe(stored.aabb.buffer);
      }
      const chain = sync.resolveMeshLodChain(world, Number(rootHandle));
      expect(chain?.levels).toEqual([{ screenSize: 0.25, meshKey: Number(lod1Handle) }]);

      // Mutate the borrowed texture's pixels in-place after upload and confirm uploaded copy is isolated.
      const uploadedTextures: Uint8Array[] = [];
      rec.source.ensureTexture = (input: { readonly data?: ArrayBufferView }) => {
        if (input.data !== undefined) {
          uploadedTextures.push(
            new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength),
          );
        }
        return ok(1 as never);
      };
      const texHandle = assets
        .createOwned({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array([10, 20, 30, 255]),
        })
        .unwrap();
      expect(sync.ensureTexture(world, texHandle)).toBe(Number(texHandle));
      const borrowedTex = runtimeAssets(assets)
        .borrowStored<{ readonly data: Uint8Array }>(Number(texHandle))
        .unwrap();
      borrowedTex.data[0] = 250;
      expect(uploadedTextures[0]?.[0]).toBe(10);
      expect(lodGuid[0]).toBe(1);
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('preserves real decoded normals for tangentFrame + vertex-color meshes on legacyvc companion upload', () => {
    const baseColored = buildGridMesh(3, 3, true); // real normals are (0, 0, 1), NOT (0, 1, 0)
    const tfMesh = packMeshTangentFrame32(baseColored).unwrap();
    expect(tfMesh.attributes.tangentFrame).toBeDefined();
    expect(tfMesh.attributes.normal).toBeUndefined();

    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(tfMesh).unwrap();
    const mat = assets.createOwned(colorSurface()).unwrap();
    const rec = createRecordingSceneSource({ supportsSplitVertexStreams: true });
    const sync = new EcsAssetSync(rec.source);
    try {
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      sync.ensureMesh(world, handle);
      const vcKey = sync.resolveSubmeshMeshKey(world, Number(handle), Number(handle), Number(mat));
      expect(String(vcKey)).toMatch(/^legacyvc:/);
      const gpu = rec.meshes.get(vcKey);
      expect(gpu).toBeDefined();
      const f32 = new Float32Array(
        (gpu?.vb as Uint8Array).buffer,
        (gpu?.vb as Uint8Array).byteOffset,
        (gpu?.vb as Uint8Array).byteLength / 4,
      );
      const n = 9;
      const ntBase = n * 3;
      for (let v = 0; v < n; v++) {
        const nt = ntBase + v * 7;
        // Real tangentFrame normal (0, 0, 1) must be preserved, NEVER overwritten with (0, 1, 0).
        expect(Math.abs(f32[nt] ?? 0)).toBeLessThan(0.02);
        expect(Math.abs(f32[nt + 1] ?? 0)).toBeLessThan(0.02);
        expect(f32[nt + 2] ?? 0).toBeGreaterThan(0.98);
        // Encoded vertex color (1, 0.5, 0.25, 4.0) preserved.
        expect(f32[nt + 3]).toBeCloseTo(1, 5);
        expect(f32[nt + 4]).toBeCloseTo(0.5, 5);
        expect(f32[nt + 5]).toBeCloseTo(0.25, 5);
        expect(f32[nt + 6]).toBeCloseTo(4, 5);
      }
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('splits double-sided thin-translucent into layer-ordered back/front pairs while keeping single-sided 2-pass and preserving rollback', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const dsMat = assets
      .createOwned(
        Materials.surface({
          shadingModel: 'thin-translucent',
          baseColor: [0.95, 0.98, 1.0, 1],
          transmittanceColor: [0.85, 0.96, 0.98],
          roughness: 0.04,
          ior: 1.5,
        }),
      )
      .unwrap();
    const dsKey = Number(dsMat);
    const ssMat = assets
      .createOwned(
        Materials.surface({
          shadingModel: 'thin-translucent',
          baseColor: [0.95, 0.98, 1.0, 1],
          transmittanceColor: [0.85, 0.96, 0.98],
          renderState: { cullMode: 'back' },
        }),
      )
      .unwrap();
    const ssKey = Number(ssMat);
    try {
      const put = vi.spyOn(rec.source, 'ensureMaterial');
      expect(sync.ensureMaterial(world, dsMat)).toBe(true);
      expect(put.mock.calls.map(([m]) => m.key)).toEqual([
        dsKey,
        `matpass:${dsKey}:1`,
        `matpass:${dsKey}:2`,
        `matpass:${dsKey}:3`,
      ]);
      expect(
        put.mock.calls.map(([m]) => [m.cullMode, m.doubleSided, m.thinTranslucentStage, m.queue]),
      ).toEqual([
        ['front', false, 'filter', 3000],
        ['front', false, 'radiance', 3001],
        ['back', false, 'filter', 3002],
        ['back', false, 'radiance', 3003],
      ]);
      expect(sync.getExtraPassMaterialKeys(dsKey)).toEqual([
        `matpass:${dsKey}:1`,
        `matpass:${dsKey}:2`,
        `matpass:${dsKey}:3`,
      ]);

      // Single-sided thin-translucent stays exact 2-pass with zero extra overhead.
      put.mockClear();
      expect(sync.ensureMaterial(world, ssMat)).toBe(true);
      expect(put.mock.calls.map(([m]) => m.key)).toEqual([ssKey, `matpass:${ssKey}:1`]);
      expect(sync.getExtraPassMaterialKeys(ssKey)).toEqual([`matpass:${ssKey}:1`]);

      // Hot-reload failure keeps existing double-sided passes live and discards only staged passes.
      const remove = vi.spyOn(rec.source, 'removeMaterial');
      put.mockClear();
      remove.mockClear();
      assets
        .replace(
          dsMat,
          Materials.surface({
            shadingModel: 'thin-translucent',
            baseColor: [1, 0.9, 0.8, 1],
            transmittanceColor: [0.9, 0.8, 0.7],
          }),
        )
        .unwrap();
      put
        .mockReturnValueOnce(ok(undefined as never))
        .mockReturnValueOnce(kernelErr('kernel-handle-invalid', 'ensureMaterial', 'pass', 'busy'));
      sync.syncTrackedRevisions(world, 1);
      expect(remove).toHaveBeenCalledWith(`matpass:${dsKey}:1:next`);
      expect(sync.getExtraPassMaterialKeys(dsKey)).toEqual([
        `matpass:${dsKey}:1`,
        `matpass:${dsKey}:2`,
        `matpass:${dsKey}:3`,
      ]);

      // Hot-reload switch from double-sided to single-sided retires all old extra passes cleanly.
      put.mockReset().mockReturnValue(ok(undefined as never));
      remove.mockClear();
      assets
        .replace(
          dsMat,
          Materials.surface({
            shadingModel: 'thin-translucent',
            baseColor: [1, 0.9, 0.8, 1],
            transmittanceColor: [0.9, 0.8, 0.7],
            renderState: { cullMode: 'back' },
          }),
        )
        .unwrap();
      sync.syncTrackedRevisions(world, 2);
      expect(sync.getExtraPassMaterialKeys(dsKey)).toEqual([`matpass:${dsKey}:1:next`]);
      expect(remove).toHaveBeenCalledWith(`matpass:${dsKey}:1`);
      expect(remove).toHaveBeenCalledWith(`matpass:${dsKey}:2`);
      expect(remove).toHaveBeenCalledWith(`matpass:${dsKey}:3`);

      // Initial admission failure on pass 2 rolls back primary and staged pass 1 cleanly.
      const mat2 = assets
        .createOwned(
          Materials.surface({
            shadingModel: 'thin-translucent',
            baseColor: [0.95, 0.98, 1.0, 1],
            transmittanceColor: [0.85, 0.96, 0.98],
          }),
        )
        .unwrap();
      const key2 = Number(mat2);
      put.mockReset();
      remove.mockClear();
      put
        .mockReturnValueOnce(ok(undefined as never))
        .mockReturnValueOnce(ok(undefined as never))
        .mockReturnValueOnce(kernelErr('kernel-handle-invalid', 'ensureMaterial', 'pass', 'busy'));
      expect(sync.ensureMaterial(world, mat2)).toBe(false);
      expect(remove).toHaveBeenCalledWith(key2);
      expect(remove).toHaveBeenCalledWith(`matpass:${key2}:1`);
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('auto-splits double-sided native transmission into queue-3001 front-culled back pass plus primary front pass', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const rec = createRecordingSceneSource();
    const sync = new EcsAssetSync(rec.source);
    const mat = assets
      .createOwned(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          transmission: 0.96,
          roughness: 0.02,
          ior: 1.52,
          thickness: 0.8,
          renderState: { cullMode: 'none' },
        }),
      )
      .unwrap();
    const key = Number(mat);
    try {
      const put = vi.spyOn(rec.source, 'ensureMaterial');
      expect(sync.ensureMaterial(world, mat)).toBe(true);
      expect(sync.hasTransmissionBackMaterials()).toBe(true);
      expect(sync.getExtraPassMaterialKeys(key)).toEqual([`matpass:${key}:trans-back`]);
      const backCall = put.mock.calls.find(([m]) => m.key === `matpass:${key}:trans-back`)?.[0];
      const frontCall = put.mock.calls.find(([m]) => m.key === key)?.[0];
      expect(backCall).toMatchObject({ cullMode: 'front', doubleSided: false, queue: 3001 });
      expect(frontCall).toMatchObject({ cullMode: 'back', doubleSided: false });
      expect(frontCall?.queue).toBeGreaterThanOrEqual(3002);

      const remove = vi.spyOn(rec.source, 'removeMaterial');
      assets
        .replace(
          mat,
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            transmission: 0.96,
            roughness: 0.02,
            renderState: { cullMode: 'back' },
          }),
        )
        .unwrap();
      sync.syncTrackedRevisions(world, 1);
      expect(sync.hasTransmissionBackMaterials()).toBe(false);
      expect(sync.getExtraPassMaterialKeys(key)).toBeUndefined();
      expect(remove).toHaveBeenCalledWith(`matpass:${key}:trans-back`);

      // Non-transmissive double-sided material incurs zero extra pass / zero transBack cost.
      const opaqueDs = assets
        .createOwned(
          Materials.standard({
            baseColor: [0.8, 0.8, 0.8, 1],
            transmission: 0,
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();
      expect(sync.ensureMaterial(world, opaqueDs)).toBe(true);
      expect(sync.hasTransmissionBackMaterials()).toBe(false);
      expect(sync.getExtraPassMaterialKeys(Number(opaqueDs))).toBeUndefined();
    } finally {
      sync.clear();
      assets.dispose();
    }
  });
});
