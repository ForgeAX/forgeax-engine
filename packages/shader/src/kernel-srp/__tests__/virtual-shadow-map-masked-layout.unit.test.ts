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
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import { VirtualShadowMapController } from '../virtual-shadow-map/vsm-controller.js';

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
