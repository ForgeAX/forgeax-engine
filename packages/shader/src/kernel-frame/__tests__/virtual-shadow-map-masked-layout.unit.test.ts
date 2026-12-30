import { expect, it } from 'vitest';
import { ClusterLodController, resolveClusterLodConfig } from '../cluster-lod/index.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import {
  type BufferId,
  type MaterialId,
  type MeshId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_MASKED, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import { KernelSceneObjects } from '../scene-objects.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import { VirtualShadowMapController } from '../virtual-shadow-map/vsm-controller.js';
import {
  canUseStandardVsmRasterForCustomShadow,
  resolveVsmMeshRasterLayout,
} from '../virtual-shadow-map/vsm-custom-raster.js';

function splitMesh(meshId: MeshId, format: GPUVertexFormat): CachedMeshRecord {
  return {
    meshId,
    skinned: false,
    vertexCount: 3,
    indexCount: 3,
    isUint32Index: false,
    hasSplitStreams: true,
    vertexStreams: [
      {
        offset: 0,
        size: 48,
        arrayStride: 16,
        attributes: [{ shaderLocation: 0, offset: 0, format }],
      },
      {
        offset: 48,
        size: 24,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
    ],
    boundsMin: [0, 0, 0],
    boundsMax: [1, 1, 0],
    submeshes: [{ firstIndex: 0, indexCount: 3, baseVertex: 0, firstVertex: 0, vertexCount: 3 }],
  };
}

function borrowPosition(mesh: CachedMeshRecord) {
  const stream = mesh.vertexStreams?.[0];
  const position = stream?.attributes[0];
  if (!stream || !position) throw new Error('Missing position stream');
  const reads: string[] = [];
  let format: GPUVertexFormat = 'float32x3';
  Object.defineProperty(stream, 'arrayStride', {
    get() {
      reads.push('stride');
      format = 'float16x4';
      return 16;
    },
  });
  Object.defineProperties(position, {
    offset: {
      get() {
        reads.push('offset');
        return reads.length === 4 ? 4 : 0;
      },
    },
    format: {
      get() {
        reads.push('format');
        const value = format;
        format = 'float32x3';
        return value;
      },
    },
  });
  return reads;
}

function checkRegistration(borrowed: boolean) {
  let next = 1;
  const formats = new Map<ShaderProgramId, GPUVertexFormat>();
  const kernel = {
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const release = () => ok(undefined);
  const assets = {
    createBuffer: () => ok(next++ as BufferId),
    writeBuffer: release,
    destroyBuffer: release,
    destroyShaderProgram: release,
    registerShaderProgram(desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) {
      const id = next++ as ShaderProgramId;
      if (desc.label?.startsWith('vsm.raster.')) {
        const format = Array.from(desc.vertexBufferLayouts?.[0]?.attributes ?? [])[0]?.format;
        if (!format) throw new Error('Missing position attribute');
        formats.set(id, format);
      }
      return ok(id);
    },
  } as unknown as KernelAssetApi;
  const clusterController = new ClusterLodController(kernel, assets, () => true);
  const vsm = new VirtualShadowMapController(kernel, assets);
  const first = 1 as MeshId,
    second = 2 as MeshId,
    materialId = 3 as MaterialId;
  const a = splitMesh(first, 'float32x3'),
    b = splitMesh(second, 'float16x4');
  const reads = borrowed ? borrowPosition(b) : undefined;
  const material: CachedMaterialRecord = {
    materialId,
    input: { key: 'mask', baseColor: [1, 1, 1, 1], alphaMode: 'mask', alphaCutoff: 0.5 },
    params: new Float32Array([1, 1, 1, 1, 0, 0, 0.5]),
    transparent: false,
    masked: true,
    canDiscard: true,
    unlit: false,
    skinned: false,
    queue: 2450,
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    roughness: 1,
    metallic: 0,
    baseColorTexId: undefined,
  };
  const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const prepare = (rows: number[]) =>
    vsm.prepareFrame({
      options: { enabled: true, maxPhysicalPages: 256, maxRasterWindows: 4 },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float',
      viewWidth: 128,
      viewHeight: 128,
      camera: { position: [0, 4, 6], viewProj: world },
      lights: [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: rows,
      resolveObject: (id) => ({
        meshId: id === 2 ? second : first,
        materialId,
        submeshStart: 0,
        queue: 2450,
        layerMask: 0xffffffff,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_MASKED,
        world,
        offset: 0,
        localBoundsMin: a.boundsMin,
        localBoundsMax: a.boundsMax,
        skinned: false,
      }),
      meshesById: new Map([
        [first, a],
        [second, b],
      ]),
      materialsByKey: new Map([['mask', material]]),
      materialsById: new Map([[materialId, material]]),
      materialMetaById: new Map([
        [materialId, { shaderProgramId: 1 as ShaderProgramId, renderStateBits: 0 }],
      ]),
      clusterController,
      clusterConfig: resolveClusterLodConfig(false),
    });
  try {
    for (const rows of [
      [1, 2, 3],
      [2, 1, 3],
    ]) {
      if (reads) reads.length = 0;
      const plan = prepare(rows);
      if (!plan) throw new Error('Missing masked VSM plan');
      const ids = plan.regularDraws.map((draw) =>
        plan.shaders.resolveRasterShader(draw.rasterLayout),
      );
      expect(ids.map((id) => formats.get(id))).toEqual(
        rows.map((id) => (id === 2 ? 'float16x4' : 'float32x3')),
      );
      expect(formats.size).toBe(2);
      if (reads) {
        expect(reads).toEqual(['stride', 'offset', 'stride', 'offset', 'format']);
        const layout = plan.regularDraws.find((d) => d.meshId === second)?.rasterLayout;
        expect(Array.from(layout?.layouts[0]?.attributes ?? [])[0]?.offset).toBe(4);
        expect(layout?.key).toBe('mk:sp:3:16:4:8:0:float32x2:float16x4');
      }
      vsm.discardPreparedFrame();
      vsm.recover();
      formats.clear();
    }
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
}

it('distinguishes split masked positions with the same stride in both registration orders', () => {
  checkRegistration(false);
});

it('keys masked split positions by the registered attributes in borrowed read order', () => {
  checkRegistration(true);
});

it('resolves packed stream-0 uint16x4+unorm8x4 skinned layouts for opaque and masked VSM raster', () => {
  const packed36Mesh: CachedMeshRecord = {
    meshId: 10 as MeshId,
    skinned: true,
    vertexCount: 4,
    indexCount: 6,
    isUint32Index: false,
    vertexStrideBytes: 80,
    hasSplitStreams: true,
    vertexStreams: [
      {
        offset: 0,
        size: 96,
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 4, offset: 12, format: 'uint16x4' },
          { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
        ],
      },
      {
        offset: 96,
        size: 32,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
      {
        offset: 128,
        size: 16,
        arrayStride: 4,
        attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
      },
    ],
    boundsMin: [0, 0, 0],
    boundsMax: [1, 1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, baseVertex: 0, firstVertex: 0, vertexCount: 4 }],
  };

  const opaque = resolveVsmMeshRasterLayout(packed36Mesh, false, true);
  if (!opaque) throw new Error('Expected packed opaque layout');
  expect(opaque.skinned).toBe(true);
  expect(opaque.masked).toBe(false);
  expect(opaque.skinJointsU32).toBe(true);
  expect(opaque.vertexStreamMask).toBe(0b1);
  expect(opaque.layouts).toHaveLength(1);
  expect(opaque.layouts[0]?.arrayStride).toBe(24);
  expect(opaque.layouts[0]?.attributes).toEqual([
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 4, offset: 12, format: 'uint16x4' },
    { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
  ]);

  const masked = resolveVsmMeshRasterLayout(packed36Mesh, true, true);
  if (!masked) throw new Error('Expected packed masked layout');
  expect(masked.skinned).toBe(true);
  expect(masked.masked).toBe(true);
  expect(masked.skinJointsU32).toBe(true);
  expect(masked.vertexStreamMask).toBe(0b11);
  expect(masked.layouts).toHaveLength(2);
  expect(masked.layouts[0]?.arrayStride).toBe(24);
  expect(masked.layouts[1]?.arrayStride).toBe(8);
  expect(masked.layouts[1]?.attributes).toEqual([
    { shaderLocation: 2, offset: 0, format: 'float32x2' },
  ]);

  // Legacy 80B stream 0 + extra UV stream 1 stays float32x4 joints (skinJointsU32 === false).
  const legacy80WithExtraUv: CachedMeshRecord = {
    ...packed36Mesh,
    meshId: 11 as MeshId,
    vertexStreams: [
      {
        offset: 0,
        size: 320,
        arrayStride: 80,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 2, offset: 24, format: 'float32x2' },
          { shaderLocation: 4, offset: 48, format: 'float32x4' },
          { shaderLocation: 5, offset: 64, format: 'float32x4' },
        ],
      },
      {
        offset: 320,
        size: 32,
        arrayStride: 8,
        attributes: [{ shaderLocation: 6, offset: 0, format: 'float32x2' }],
      },
    ],
  };
  const legacyMasked = resolveVsmMeshRasterLayout(legacy80WithExtraUv, true, true);
  if (!legacyMasked) throw new Error('Expected legacy 80B masked layout');
  expect(legacyMasked.skinJointsU32).toBeUndefined();
  expect(legacyMasked.vertexStreamMask).toBe(0b1);
  expect(legacyMasked.layouts).toHaveLength(1);
  expect(legacyMasked.layouts[0]?.arrayStride).toBe(80);
  expect(legacyMasked.layouts[0]?.attributes).toEqual([
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 2, offset: 24, format: 'float32x2' },
    { shaderLocation: 4, offset: 48, format: 'float32x4' },
    { shaderLocation: 5, offset: 64, format: 'float32x4' },
  ]);
  expect(opaque.key).not.toBe(legacyMasked.key);

  // Incomplete split-stream skinned/masked meshes must be rejected instead of falling back to 80B interleaved.
  const missingJoints: CachedMeshRecord = {
    ...packed36Mesh,
    vertexStreams: [
      {
        offset: 0,
        size: 64,
        arrayStride: 16,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 5, offset: 12, format: 'unorm8x4' },
        ],
      },
      {
        offset: 64,
        size: 32,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
    ],
  };
  expect(resolveVsmMeshRasterLayout(missingJoints, false, true)).toBeUndefined();
  expect(resolveVsmMeshRasterLayout(missingJoints, true, true)).toBeUndefined();

  const packedStream0 = packed36Mesh.vertexStreams?.[0];
  if (!packedStream0) throw new Error('Expected packed stream 0');
  const missingMaskedUv: CachedMeshRecord = {
    ...packed36Mesh,
    vertexStreams: [
      packedStream0,
      {
        offset: 96,
        size: 16,
        arrayStride: 4,
        attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
      },
    ],
  };
  expect(resolveVsmMeshRasterLayout(missingMaskedUv, false, true)).toBeDefined();
  expect(resolveVsmMeshRasterLayout(missingMaskedUv, true, true)).toBeUndefined();
  expect(resolveVsmMeshRasterLayout(missingMaskedUv, true, false)).toBeUndefined();
});

it('registers vec4<u32> WGSL joints input for packed uint16x4 skinned VSM casters', () => {
  let next = 1;
  const registeredCode = new Map<ShaderProgramId, string>();
  const kernel = {
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const release = () => ok(undefined);
  const assets = {
    createBuffer: () => ok(next++ as BufferId),
    writeBuffer: release,
    destroyBuffer: release,
    destroyShaderProgram: release,
    registerShaderProgram(desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) {
      const id = next++ as ShaderProgramId;
      if (desc.label?.startsWith('vsm.raster.')) {
        registeredCode.set(id, desc.code);
      }
      return ok(id);
    },
  } as unknown as KernelAssetApi;
  const clusterController = new ClusterLodController(kernel, assets, () => true);
  const vsm = new VirtualShadowMapController(kernel, assets);
  const meshId = 1 as MeshId;
  const materialId = 2 as MaterialId;
  const packedMesh: CachedMeshRecord = {
    meshId,
    skinned: true,
    vertexCount: 3,
    indexCount: 3,
    isUint32Index: false,
    vertexStrideBytes: 80,
    hasSplitStreams: true,
    vertexStreams: [
      {
        offset: 0,
        size: 72,
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 4, offset: 12, format: 'uint16x4' },
          { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
        ],
      },
      {
        offset: 72,
        size: 24,
        arrayStride: 8,
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
    ],
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 3, baseVertex: 0, firstVertex: 0, vertexCount: 3 }],
  };
  const material: CachedMaterialRecord = {
    materialId,
    input: { key: 'skin-opaque', baseColor: [1, 1, 1, 1] },
    params: new Float32Array([1, 1, 1, 1, 0, 0, 0]),
    transparent: false,
    masked: false,
    canDiscard: false,
    unlit: false,
    skinned: true,
    queue: 2000,
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    roughness: 1,
    metallic: 0,
    baseColorTexId: undefined,
  };
  const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  try {
    const plan = vsm.prepareFrame({
      options: { enabled: true, maxPhysicalPages: 256, maxRasterWindows: 4 },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float',
      viewWidth: 128,
      viewHeight: 128,
      camera: { position: [0, 4, 6], viewProj: world },
      lights: [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: [1],
      resolveObject: () => ({
        meshId,
        materialId,
        submeshStart: 0,
        queue: 2000,
        layerMask: 0xffffffff,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
        world,
        offset: 0,
        localBoundsMin: packedMesh.boundsMin,
        localBoundsMax: packedMesh.boundsMax,
        skinned: true,
      }),
      meshesById: new Map([[meshId, packedMesh]]),
      materialsByKey: new Map([['skin-opaque', material]]),
      materialsById: new Map([[materialId, material]]),
      materialMetaById: new Map([
        [materialId, { shaderProgramId: 1 as ShaderProgramId, renderStateBits: 0 }],
      ]),
      clusterController,
      clusterConfig: resolveClusterLodConfig(false),
    });
    if (!plan) throw new Error('Missing skinned VSM plan');
    expect(plan.regularDraws).toHaveLength(1);
    const draw = plan.regularDraws[0];
    if (!draw) throw new Error('Missing skinned draw');
    const shaderId = plan.shaders.resolveRasterShader(draw.rasterLayout);
    const code = registeredCode.get(shaderId) ?? '';
    expect(code).toContain('@location(4) joints: vec4<u32>');
    expect(code).toContain('s_skin_joints[base_j + joints.x]');
    vsm.discardPreparedFrame();
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
});

it('gates Tier 1 VSM fast path on engine-synthesized standard shadow records rather than key prefixes', () => {
  const userCustomLayout = {
    options: { customMaterialLayout: [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }] },
  } as unknown as Parameters<typeof canUseStandardVsmRasterForCustomShadow>[1];
  const synthesizedWaveELayout = {
    synthesizedStandardShadow: true,
    options: { customMaterialLayout: [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }] },
  } as unknown as Parameters<typeof canUseStandardVsmRasterForCustomShadow>[1];

  // Engine-synthesized Wave E standard PBR shadow shader uses Tier 1 VSM raster.
  expect(
    canUseStandardVsmRasterForCustomShadow(
      {
        key: 'wave-e-skinned',
        baseColor: [1, 1, 1, 1],
        skinned: true,
        tangentFrame32: true,
        customShadowShaderKey: '__wave_e_shd_1',
      },
      synthesizedWaveELayout,
    ),
  ).toBe(true);

  // Prefix spoofing (`__wave_e_shd_user`) with customMaterialLayout MUST NOT bypass Tier 2 gating.
  expect(
    canUseStandardVsmRasterForCustomShadow(
      {
        key: 'spoofed-prefix-user-shadow',
        baseColor: [1, 1, 1, 1],
        customShadowShaderKey: '__wave_e_shd_user',
      },
      userCustomLayout,
    ),
  ).toBe(false);

  expect(
    canUseStandardVsmRasterForCustomShadow(
      {
        key: 'wave-e-alphahash',
        baseColor: [1, 1, 1, 1],
        alphaHash: true,
        customShadowShaderKey: '__wave_e_shd_2',
      },
      synthesizedWaveELayout,
    ),
  ).toBe(false);

  expect(
    canUseStandardVsmRasterForCustomShadow(
      {
        key: 'user-custom-shadow',
        baseColor: [1, 1, 1, 1],
        customShadowShaderKey: 'my_custom_shadow_shader',
      },
      userCustomLayout,
    ),
  ).toBe(false);
});

it('uses shadowBoundsWorld uniformly across dynamic tracking, material/mesh invalidation, and full caster collection', () => {
  const objects = new KernelSceneObjects();
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const translated100 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]);
  const meshId = 1 as MeshId;
  const materialId = 11 as MaterialId;

  objects.begin();
  objects.update(
    {
      entityId: 1,
      meshKey: 'skinned-mesh',
      materialKey: 'masked-mat',
      worldMatrix: identity,
      shadowBoundsMatrix: translated100,
    },
    meshId,
    materialId,
    { boundsMin: [-1, -1, -1], boundsMax: [1, 1, 1] },
    OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_MASKED,
    2000,
    1,
    true,
  );

  // 1. Dynamic change tracking uses shadowBoundsMatrix -> X in [99, 101].
  expect(
    Array.from(
      objects.dynamicShadowChanges.boxes.subarray(0, objects.dynamicShadowChanges.boxCount * 6),
    ),
  ).toEqual([99, -1, -1, 101, 1, 1]);

  // 2. Material invalidation callback must emit [99, 101], not identity [-1, 1].
  const matBoxes: number[][] = [];
  const matCount = objects.collectShadowBoundsForMaterialIds([materialId], (...b) =>
    matBoxes.push(b),
  );
  expect(matCount).toBe(1);
  expect(matBoxes).toEqual([[99, -1, -1, 101, 1, 1]]);

  // 3. Full caster collection must emit [99, 101], not identity [-1, 1].
  const allBoxes: number[][] = [];
  const allCount = objects.collectAllShadowCasterWorldBounds((...b) => allBoxes.push(b));
  expect(allCount).toBe(1);
  expect(allBoxes).toEqual([[99, -1, -1, 101, 1, 1]]);

  // 4. Mesh bounds replacement (half-width 1 -> 2) must emit old [99, 101] and new [98, 102].
  const meshBoxes: number[][] = [];
  const meshCount = objects.updateMeshBoundsAndCollectShadowWorldBounds(
    meshId,
    { boundsMin: [-2, -2, -2], boundsMax: [2, 2, 2] },
    (...b) => meshBoxes.push(b),
  );
  expect(meshCount).toBe(1);
  expect(meshBoxes).toEqual([
    [99, -1, -1, 101, 1, 1],
    [98, -2, -2, 102, 2, 2],
  ]);
});

it('uses shadowBoundsWorld for VSM culling when a world-space skinned caster keeps identity worldMatrix', () => {
  let next = 1;
  const kernel = {
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const release = () => ok(undefined);
  const assets = {
    createBuffer: () => ok(next++ as BufferId),
    writeBuffer: release,
    destroyBuffer: release,
    destroyShaderProgram: release,
    registerShaderProgram: () => ok(next++ as ShaderProgramId),
  } as unknown as KernelAssetApi;
  const clusterController = new ClusterLodController(kernel, assets, () => true);
  const vsm = new VirtualShadowMapController(kernel, assets);
  const meshId = 1 as MeshId;
  const materialId = 2 as MaterialId;
  const mesh: CachedMeshRecord = {
    meshId,
    skinned: true,
    vertexCount: 3,
    indexCount: 3,
    isUint32Index: false,
    vertexStrideBytes: 80,
    boundsMin: [-0.5, 0, -0.5],
    boundsMax: [0.5, 1.8, 0.5],
    submeshes: [{ firstIndex: 0, indexCount: 3, baseVertex: 0, firstVertex: 0, vertexCount: 3 }],
  };
  const material: CachedMaterialRecord = {
    materialId,
    input: { key: 'skin-ws', baseColor: [1, 1, 1, 1] },
    params: new Float32Array([1, 1, 1, 1, 0, 0, 0]),
    transparent: false,
    masked: false,
    canDiscard: false,
    unlit: false,
    skinned: true,
    queue: 2000,
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    roughness: 1,
    metallic: 0,
    baseColorTexId: undefined,
  };
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const farWorld = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1820, 5.7, 1205, 1]);
  try {
    const plan = vsm.prepareFrame({
      options: { enabled: true, maxPhysicalPages: 256, maxRasterWindows: 4 },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float',
      viewWidth: 128,
      viewHeight: 128,
      camera: { position: [-1820, 9.7, 1211], viewProj: identity },
      lights: [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: [1],
      resolveObject: () => ({
        meshId,
        materialId,
        submeshStart: 0,
        queue: 2000,
        layerMask: 0xffffffff,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
        world: identity,
        offset: 0,
        shadowBoundsWorld: farWorld,
        localBoundsMin: mesh.boundsMin,
        localBoundsMax: mesh.boundsMax,
        skinned: true,
      }),
      meshesById: new Map([[meshId, mesh]]),
      materialsByKey: new Map([['skin-ws', material]]),
      materialsById: new Map([[materialId, material]]),
      materialMetaById: new Map([
        [materialId, { shaderProgramId: 1 as ShaderProgramId, renderStateBits: 0 }],
      ]),
      clusterController,
      clusterConfig: resolveClusterLodConfig(false),
    });
    if (!plan) throw new Error('Missing world-space skinned VSM plan');
    expect(plan.regularDraws).toHaveLength(1);
    expect(plan.regularDraws[0]?.skinned).toBe(true);
    vsm.discardPreparedFrame();
  } finally {
    vsm.dispose();
    clusterController.dispose();
  }
});
