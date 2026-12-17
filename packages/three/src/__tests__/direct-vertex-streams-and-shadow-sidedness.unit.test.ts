import type {
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardSceneRenderer,
  MaterialId,
  MeshId,
} from '@forgeax/engine-render-kernel';
import { ok, srgbChannelToLinear } from '@forgeax/engine-types';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BackSide,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DataUtils,
  DoubleSide,
  DynamicDrawUsage,
  Float16BufferAttribute,
  Float32BufferAttribute,
  FrontSide,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  MeshStandardMaterial,
  RGBAFormat,
  SRGBColorSpace,
  StreamDrawUsage,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import { positionLocal, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import {
  applyMorphTargetsToStaging,
  morphBaseVertices,
  packGeometryVertices,
  packPointsBillboardVertices,
} from '../direct/direct-geometry-packing';
import { resolveMaterialShadowCullMode } from '../direct/direct-material-packing';

function makeTriangleGeometry(): BufferGeometry {
  const geo = new BufferGeometry();
  geo.setAttribute(
    'position',
    new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
  );
  geo.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  geo.setAttribute(
    'tangent',
    new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, -1, 0, 1, 0, 1]), 4),
  );
  return geo;
}

function createRecordingRenderer(supportsScene4Bgl = true) {
  let nextMeshId = 1;
  let nextMatId = 1;
  const ensuredMeshes: KernelStandardMeshInput[] = [];
  const updatedVertices: Array<{ readonly key: string | number; readonly vertices: Float32Array }> =
    [];
  const meshRecords = new Map<string, Record<string, unknown>>();
  const materialRecords = new Map<string, Record<string, unknown>>();
  const materialSpecs: KernelStandardMaterialInput[] = [];
  const registeredShaders = new Map<string, { cullMode?: string; skinned?: boolean }>();

  const renderer = {
    supportsScene4Bgl,
    retainsForRecovery: false,
    ensureMesh(input: KernelStandardMeshInput) {
      ensuredMeshes.push(input);
      const stride = input.skinned ? 20 : 12;
      const vertexCount = Math.floor(input.vertices.length / stride);
      const indexCount = input.indices?.length ?? 0;
      const hasSplitStreams =
        supportsScene4Bgl &&
        input.skinned !== true &&
        input.splitVertexData !== undefined &&
        input.vertexStreams !== undefined &&
        input.vertexStreams.length > 0;
      meshRecords.set(String(input.key), {
        meshId: nextMeshId++ as MeshId,
        skinned: input.skinned === true,
        vertexCount,
        indexCount,
        isUint32Index: input.indices instanceof Uint32Array,
        hasSplitStreams,
        submeshes: input.submeshes ?? [],
        boundsMin: input.boundsMin ?? [0, 0, 0],
        boundsMax: input.boundsMax ?? [0, 0, 0],
      });
      return ok(meshRecords.get(String(input.key))?.meshId as MeshId);
    },
    getMeshRecord: (key: string) => meshRecords.get(key),
    updateMeshVertices(key: string | number, vertices: Float32Array) {
      updatedVertices.push({ key, vertices: new Float32Array(vertices) });
      return ok(true);
    },
    removeMesh(key: string) {
      meshRecords.delete(key);
    },
    ensureTexture: () => ok(1),
    ensureSampler: () => ok(1),
    getSamplerId: () => undefined,
    registerCustomShader(
      key: string,
      _wgsl: string,
      opts: { cullMode?: string; skinned?: boolean },
    ) {
      registeredShaders.set(key, opts);
      return ok(registeredShaders.size);
    },
    ensureMaterial(spec: KernelStandardMaterialInput) {
      materialSpecs.push(spec);
      const id = nextMatId++ as MaterialId;
      materialRecords.set(String(spec.key), { materialId: id, queue: 2000 });
      return ok(id);
    },
    getMaterialRecord: (key: string) => materialRecords.get(key),
    updateMaterialExtraParams: () => ok(undefined),
    removeMaterial(key: string) {
      materialRecords.delete(key);
    },
    removeTexture() {},
    removeSampler() {},
  } as unknown as KernelStandardSceneRenderer;

  return {
    renderer,
    ensuredMeshes,
    updatedVertices,
    materialSpecs,
    registeredShaders,
  };
}

describe('Three.js COLOR_0.a, sRGB color metadata, split vertex streams, morph targets, and #4869 shadow sidedness', () => {
  describe('VTX-P0-4 item 3 & VTX-P2-1: RGBA vertex alpha and color space handling', () => {
    it('encodes 3 + clamp(alpha, 0, 1) in tangent.w and raw RGBA in Stream 3 across Float32, Uint8, Float16, Interleaved, and getter attributes', () => {
      // 1. Float32 RGBA (including clamped out-of-range alpha values)
      const geoF32 = makeTriangleGeometry();
      geoF32.setAttribute(
        'color',
        new BufferAttribute(
          new Float32Array([
            0.2,
            0.4,
            0.6,
            0.25, // normal alpha
            0.8,
            0.1,
            0.3,
            -0.5, // clamps to 0 -> 3.0
            0.5,
            0.5,
            0.5,
            1.5, // clamps to 1 -> 4.0
          ]),
          4,
        ),
      );
      const packedF32 = packGeometryVertices(geoF32, false, 'triangle-list');
      expect(packedF32.vertices[8]).toBeCloseTo(0.2, 6);
      expect(packedF32.vertices[9]).toBeCloseTo(0.4, 6);
      expect(packedF32.vertices[10]).toBeCloseTo(0.6, 6);
      expect(packedF32.vertices[11]).toBeCloseTo(3.25, 6);
      expect(packedF32.vertices[12 + 11]).toBeCloseTo(3.0, 6);
      expect(packedF32.vertices[24 + 11]).toBeCloseTo(4.0, 6);

      // Stream 3 (@location(13)) carries direct float32x4 [r, g, b, a]
      expect(packedF32.vertexStreams).toHaveLength(4);
      const colStreamBase = 3 * 12;
      expect(packedF32.splitVertexData?.[colStreamBase]).toBeCloseTo(0.2, 6);
      expect(packedF32.splitVertexData?.[colStreamBase + 1]).toBeCloseTo(0.4, 6);
      expect(packedF32.splitVertexData?.[colStreamBase + 2]).toBeCloseTo(0.6, 6);
      expect(packedF32.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(0.25, 6);

      // 2. Normalized Uint8 RGBA (stays linear per Three.js / glTF 2.0 COLOR_0)
      const geoU8 = makeTriangleGeometry();
      geoU8.setAttribute(
        'color',
        new BufferAttribute(
          new Uint8Array([51, 102, 153, 128, 0, 255, 0, 0, 255, 0, 0, 255]),
          4,
          true,
        ),
      );
      const packedU8 = packGeometryVertices(geoU8, false, 'triangle-list');
      expect(packedU8.vertices[8]).toBeCloseTo(51 / 255, 6);
      expect(packedU8.vertices[11]).toBeCloseTo(3 + 128 / 255, 5);
      expect(packedU8.vertices[12 + 11]).toBeCloseTo(3, 6);
      expect(packedU8.vertices[24 + 11]).toBeCloseTo(4, 6);
      expect(packedU8.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(128 / 255, 6);

      // 3. Float16 RGBA
      const geoF16 = makeTriangleGeometry();
      geoF16.setAttribute(
        'color',
        new Float16BufferAttribute(
          new Uint16Array([
            DataUtils.toHalfFloat(0.5),
            DataUtils.toHalfFloat(0.25),
            DataUtils.toHalfFloat(0.75),
            DataUtils.toHalfFloat(0.5),
            DataUtils.toHalfFloat(1),
            DataUtils.toHalfFloat(1),
            DataUtils.toHalfFloat(1),
            DataUtils.toHalfFloat(0.25),
            DataUtils.toHalfFloat(0),
            DataUtils.toHalfFloat(0),
            DataUtils.toHalfFloat(0),
            DataUtils.toHalfFloat(1),
          ]),
          4,
        ),
      );
      const packedF16 = packGeometryVertices(geoF16, false, 'triangle-list');
      expect(packedF16.vertices[11]).toBeCloseTo(3.5, 3);
      expect(packedF16.vertices[12 + 11]).toBeCloseTo(3.25, 3);
      expect(packedF16.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(0.5, 3);

      // 4. Interleaved RGBA
      const ib = new InterleavedBuffer(
        new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.8, 0.7, 0.6]),
        4,
      );
      const geoInterleaved = makeTriangleGeometry();
      geoInterleaved.setAttribute('color', new InterleavedBufferAttribute(ib, 4, 0));
      const packedInterleaved = packGeometryVertices(geoInterleaved, false, 'triangle-list');
      expect(packedInterleaved.vertices[11]).toBeCloseTo(3.4, 5);
      expect(packedInterleaved.vertices[12 + 11]).toBeCloseTo(3.8, 5);
      expect(packedInterleaved.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(0.4, 5);

      // 5. Getter-only fallback (unsupported typed array Float64Array)
      const geoGetter = makeTriangleGeometry();
      geoGetter.setAttribute(
        'color',
        new BufferAttribute(
          new Float64Array([0.2, 0.3, 0.4, 0.75, 0.1, 0.1, 0.1, 0.5, 0.9, 0.8, 0.7, 0.0]),
          4,
        ),
      );
      const packedGetter = packGeometryVertices(geoGetter, false, 'triangle-list');
      expect(packedGetter.vertices[11]).toBeCloseTo(3.75, 5);
      expect(packedGetter.vertices[12 + 11]).toBeCloseTo(3.5, 5);
      expect(packedGetter.vertices[24 + 11]).toBeCloseTo(3.0, 5);
      expect(packedGetter.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(0.75, 5);

      // 6. RGB (itemSize === 3) preserves legacy 2 marker in @location(3).w and alpha = 1 in Stream 3
      const geoRgb = makeTriangleGeometry();
      geoRgb.setAttribute(
        'color',
        new BufferAttribute(new Float32Array([0.2, 0.4, 0.6, 0.1, 0.2, 0.3, 0.9, 0.8, 0.7]), 3),
      );
      const packedRgb = packGeometryVertices(geoRgb, false, 'triangle-list');
      expect(packedRgb.vertices[11]).toBe(2);
      expect(packedRgb.splitVertexData?.[colStreamBase + 3]).toBe(1);

      // 7. Points billboard RGBA color preserves vertex alpha
      const ptsGeo = new BufferGeometry();
      ptsGeo.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0]), 3));
      ptsGeo.setAttribute('color', new BufferAttribute(new Float32Array([0.4, 0.5, 0.6, 0.35]), 4));
      const pts = packPointsBillboardVertices(
        ptsGeo,
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        undefined,
        undefined,
        100,
        100,
        1,
        4,
        false,
        true,
      );
      expect(pts?.vertices[11]).toBeCloseTo(3.35, 5);
    });

    it('decodes RGB from sRGB to linear while keeping alpha linear when color attribute carries explicit srgb metadata', () => {
      const geo = makeTriangleGeometry();
      const srgbAttr = new BufferAttribute(
        new Uint8Array([128, 64, 192, 128, 255, 0, 128, 64, 0, 128, 255, 255]),
        4,
        true,
      ) as BufferAttribute & { colorSpace?: string };
      srgbAttr.colorSpace = SRGBColorSpace;
      geo.setAttribute('color', srgbAttr);

      const packed = packGeometryVertices(geo, false, 'triangle-list');
      expect(packed.vertices[8]).toBeCloseTo(srgbChannelToLinear(128 / 255), 5);
      expect(packed.vertices[9]).toBeCloseTo(srgbChannelToLinear(64 / 255), 5);
      expect(packed.vertices[10]).toBeCloseTo(srgbChannelToLinear(192 / 255), 5);
      // Alpha stays linear (never gamma-decoded)
      expect(packed.vertices[11]).toBeCloseTo(3 + 128 / 255, 5);

      const colStreamBase = 3 * 12;
      expect(packed.splitVertexData?.[colStreamBase]).toBeCloseTo(
        srgbChannelToLinear(128 / 255),
        5,
      );
      expect(packed.splitVertexData?.[colStreamBase + 3]).toBeCloseTo(128 / 255, 6);
    });
  });

  describe('VTX-P0-1 item 6: Three.js split vertex streams & cache upload/fallback', () => {
    it('emits 12B pos + 28B norm/tan + 8B uv (+ 16B color@loc13) split layout matching ecs-asset-sync', () => {
      const geo = makeTriangleGeometry();
      const packed = packGeometryVertices(geo, false, 'triangle-list');

      expect(packed.vertexStreams).toEqual([
        {
          offset: 0,
          size: 3 * 12,
          arrayStride: 12,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
        },
        {
          offset: 3 * 12,
          size: 3 * 28,
          arrayStride: 28,
          attributes: [
            { shaderLocation: 1, offset: 0, format: 'float32x3' },
            { shaderLocation: 3, offset: 12, format: 'float32x4' },
          ],
        },
        {
          offset: 3 * 40,
          size: 3 * 8,
          arrayStride: 8,
          attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
        },
      ]);
      expect(packed.splitVertexData?.length).toBe(3 * 12);
      // Verify Stream 0 positions
      expect(Array.from(packed.splitVertexData?.slice(0, 9) ?? [])).toEqual([
        0, 0, 0, 1, 0, 0, 0, 1, 0,
      ]);
      // Verify Stream 1 vertex 1 normal (0,0,1) + tangent (1,0,0,-1)
      expect(Array.from(packed.splitVertexData?.slice(9 + 7, 9 + 14) ?? [])).toEqual([
        0, 0, 1, 1, 0, 0, -1,
      ]);
      // Verify Stream 2 UVs
      expect(Array.from(packed.splitVertexData?.slice(30, 36) ?? [])).toEqual([0, 0, 1, 0, 0, 1]);

      // Colored mesh appends Stream 3 @location(13) float32x4 (16B/vtx)
      geo.setAttribute(
        'color',
        new BufferAttribute(new Float32Array([1, 0, 0, 0.5, 0, 1, 0, 0.75, 0, 0, 1, 1.0]), 4),
      );
      const colored = packGeometryVertices(geo, false, 'triangle-list');
      expect(colored.vertexStreams).toHaveLength(4);
      expect(colored.vertexStreams?.[3]).toEqual({
        offset: 3 * 48,
        size: 3 * 16,
        arrayStride: 16,
        attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
      });
      expect(colored.splitVertexData?.length).toBe(3 * 16);
      // Stream 1 still preserves @location(3) legacy color + 3+a for backward compatibility
      expect(colored.splitVertexData?.[9 + 3]).toBeCloseTo(1, 6);
      expect(colored.splitVertexData?.[9 + 6]).toBeCloseTo(3.5, 6);
      // Stream 3 carries direct RGBA
      expect(Array.from(colored.splitVertexData?.slice(36, 48) ?? [])).toEqual([
        1, 0, 0, 0.5, 0, 1, 0, 0.75, 0, 0, 1, 1.0,
      ]);
    });

    it('uploads split streams in ThreeDirectAssetCache, updates planar buffers in-place, and falls back cleanly for dynamic, skinned, morphed, line, and WebGL2 meshes', () => {
      const h = createRecordingRenderer(true);
      const cache = new ThreeDirectAssetCache(h.renderer);

      // 1. Static non-skinned triangle mesh uploads split streams
      const staticGeo = makeTriangleGeometry();
      const staticEntry = cache.ensureMesh(staticGeo, false, false, 'triangle-list');
      expect(staticEntry?.record.hasSplitStreams).toBe(true);
      expect(h.ensuredMeshes.at(-1)?.vertexStreams).toHaveLength(3);
      expect(h.ensuredMeshes.at(-1)?.splitVertexData?.length).toBe(3 * 12);

      // In-place position edit on split mesh uploads planar splitVertexData (not interleaved!)
      const posAttr = staticGeo.getAttribute('position') as BufferAttribute;
      posAttr.setXYZ(1, 5, 6, 7);
      posAttr.needsUpdate = true;
      cache.beginFrameEpoch();
      const updated = cache.ensureMesh(staticGeo, false, false, 'triangle-list');
      expect(updated?.key).toBe(staticEntry?.key);
      expect(h.updatedVertices).toHaveLength(1);
      // Planar layout puts vertex 1 position at floats 3..5 (interleaved would put it at 12..14)
      expect(Array.from(h.updatedVertices[0]?.vertices.slice(3, 6) ?? [])).toEqual([5, 6, 7]);

      // Adding a color attribute changes stream count 3 -> 4, cleanly re-registering instead of corrupting
      staticGeo.setAttribute(
        'color',
        new BufferAttribute(new Float32Array([1, 0, 0, 0.5, 0, 1, 0, 1, 0, 0, 1, 1]), 4),
      );
      cache.beginFrameEpoch();
      const reReg = cache.ensureMesh(staticGeo, false, false, 'triangle-list');
      expect(reReg?.key).not.toBe(staticEntry?.key);
      expect(h.ensuredMeshes.at(-1)?.vertexStreams).toHaveLength(4);

      // 2. Dynamic usage (DynamicDrawUsage / StreamDrawUsage) falls back cleanly to interleaved
      for (const usage of [DynamicDrawUsage, StreamDrawUsage]) {
        const dynGeo = makeTriangleGeometry();
        (dynGeo.getAttribute('position') as BufferAttribute).setUsage(usage);
        const dynEntry = cache.ensureMesh(dynGeo, false, false, 'triangle-list');
        expect(dynEntry?.record.hasSplitStreams).toBe(false);
        expect(h.ensuredMeshes.at(-1)?.splitVertexData).toBeUndefined();
        expect(h.ensuredMeshes.at(-1)?.vertexStreams).toBeUndefined();
      }

      // 3. Skinned mesh falls back to interleaved
      const skinnedGeo = makeTriangleGeometry();
      skinnedGeo.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(12), 4));
      skinnedGeo.setAttribute(
        'skinWeight',
        new BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 4),
      );
      cache.ensureMesh(skinnedGeo, true, false, 'triangle-list');
      expect(h.ensuredMeshes.at(-1)?.splitVertexData).toBeUndefined();

      // 4. Line-list falls back to interleaved
      const lineGeo = makeTriangleGeometry();
      cache.ensureMesh(lineGeo, false, false, 'line-list');
      expect(h.ensuredMeshes.at(-1)?.splitVertexData).toBeUndefined();

      // 5. Morphed mesh falls back to interleaved
      const morphGeo = makeTriangleGeometry();
      morphGeo.morphTargetsRelative = true;
      morphGeo.morphAttributes.normal = [
        new Float32BufferAttribute(new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0]), 3),
      ];
      const morphMesh = new Mesh(morphGeo);
      morphMesh.morphTargetInfluences = [0.5];
      const morphEntry = cache.ensureMorphTargetMesh(morphMesh, morphGeo, false);
      expect(morphEntry?.record.hasSplitStreams).toBe(false);
      expect(h.ensuredMeshes.at(-1)?.splitVertexData).toBeUndefined();

      // 6. WebGL2 / non-4BGL renderer omits split streams
      const webgl = createRecordingRenderer(false);
      const webglCache = new ThreeDirectAssetCache(webgl.renderer);
      const wEntry = webglCache.ensureMesh(makeTriangleGeometry(), false, false, 'triangle-list');
      expect(wEntry?.record.hasSplitStreams).toBe(false);
      expect(webgl.ensuredMeshes.at(-1)?.splitVertexData).toBeUndefined();
    });
  });

  describe('VTX-P1-4: Three.js normal-only, tangent, and RGBA color morph targets', () => {
    it('applies normal-only morph targets without morphAttributes.position and routes through ThreeDirectAssetCache morph path', () => {
      const geo = makeTriangleGeometry();
      geo.morphTargetsRelative = true;
      geo.morphAttributes.normal = [
        new Float32BufferAttribute(new Float32Array([1, 0, -1, 0, 1, -1, -1, 0, 0]), 3),
      ];

      const packed = packGeometryVertices(geo, false, 'triangle-list', undefined, 0, false);
      const staging = new Float32Array(packed.vertices);
      const base = morphBaseVertices(staging, 12, packed.vertexCount);

      applyMorphTargetsToStaging(geo, [0.5], base, staging, 12, packed.vertexCount);
      // Vertex 0: rest normal (0,0,1) + 0.5 * (1,0,-1) = (0.5, 0, 0.5), position unchanged
      expect(staging[0]).toBe(0);
      expect(staging[3]).toBeCloseTo(0.5, 5);
      expect(staging[4]).toBeCloseTo(0, 5);
      expect(staging[5]).toBeCloseTo(0.5, 5);
      // Vertex 1: rest normal (0,0,1) + 0.5 * (0,1,-1) = (0, 0.5, 0.5)
      expect(staging[12 + 3]).toBeCloseTo(0, 5);
      expect(staging[12 + 4]).toBeCloseTo(0.5, 5);
      expect(staging[12 + 5]).toBeCloseTo(0.5, 5);

      // Verify ThreeDirectAssetCache updates vertices in-place when weights change on a normal-only morph
      const h = createRecordingRenderer(true);
      const cache = new ThreeDirectAssetCache(h.renderer);
      const mesh = new Mesh(geo);
      mesh.morphTargetInfluences = [0.5];
      const entry = cache.ensureMorphTargetMesh(mesh, geo, false);
      expect(entry?.key.startsWith('three-morph-mesh-')).toBe(true);
      expect(h.ensuredMeshes.at(-1)?.vertices[3]).toBeCloseTo(0.5, 5);

      mesh.morphTargetInfluences = [1.0];
      cache.ensureMorphTargetMesh(mesh, geo, false);
      expect(h.updatedVertices).toHaveLength(1);
      expect(h.updatedVertices[0]?.vertices[3]).toBeCloseTo(1.0, 5);
      expect(h.updatedVertices[0]?.vertices[5]).toBeCloseTo(0.0, 5);
    });

    it('applies morphAttributes.tangent (3-component and 4-component) while preserving handedness w and protecting vertex colors', () => {
      const geo = makeTriangleGeometry();
      geo.morphTargetsRelative = true;
      // 3-component glTF tangent morph deltas
      (geo.morphAttributes as Record<string, BufferAttribute[]>).tangent = [
        new Float32BufferAttribute(new Float32Array([0, 1, 0, -1, 0, 1, 1, -1, 0]), 3),
      ];

      const packed = packGeometryVertices(geo, false, 'triangle-list', undefined, 0, false);
      const staging = new Float32Array(packed.vertices);
      const base = morphBaseVertices(staging, 12, packed.vertexCount);

      applyMorphTargetsToStaging(geo, [0.5], base, staging, 12, packed.vertexCount);
      // Vertex 0: rest (1,0,0,+1) + 0.5*(0,1,0) -> (1, 0.5, 0, +1)
      expect(staging[8]).toBeCloseTo(1, 5);
      expect(staging[9]).toBeCloseTo(0.5, 5);
      expect(staging[10]).toBeCloseTo(0, 5);
      expect(staging[11]).toBe(1);
      // Vertex 1: rest (1,0,0,-1) + 0.5*(-1,0,1) -> (0.5, 0, 0.5, -1) — handedness -1 preserved!
      expect(staging[12 + 8]).toBeCloseTo(0.5, 5);
      expect(staging[12 + 9]).toBeCloseTo(0, 5);
      expect(staging[12 + 10]).toBeCloseTo(0.5, 5);
      expect(staging[12 + 11]).toBe(-1);

      // Non-relative (absolute) tangent morph target
      const absGeo = makeTriangleGeometry();
      absGeo.morphTargetsRelative = false;
      (absGeo.morphAttributes as Record<string, BufferAttribute[]>).tangent = [
        new Float32BufferAttribute(new Float32Array([0, 1, 0, 0, 0, 1, 0, 0, 1]), 3),
      ];
      const absPacked = packGeometryVertices(absGeo, false, 'triangle-list', undefined, 0, false);
      const absStaging = new Float32Array(absPacked.vertices);
      const absBase = morphBaseVertices(absStaging, 12, absPacked.vertexCount);
      applyMorphTargetsToStaging(absGeo, [0.5], absBase, absStaging, 12, absPacked.vertexCount);
      // Vertex 0: lerp((1,0,0), (0,1,0), 0.5) = (0.5, 0.5, 0), w = +1
      expect(absStaging[8]).toBeCloseTo(0.5, 5);
      expect(absStaging[9]).toBeCloseTo(0.5, 5);
      expect(absStaging[11]).toBe(1);

      // Colored mesh: tangent morph must NOT overwrite vertex colors encoded in words 8..11
      const colGeo = makeTriangleGeometry();
      colGeo.setAttribute(
        'color',
        new BufferAttribute(
          new Float32Array([0.2, 0.4, 0.6, 0.5, 0.1, 0.2, 0.3, 1, 1, 1, 1, 1]),
          4,
        ),
      );
      colGeo.morphTargetsRelative = true;
      (colGeo.morphAttributes as Record<string, BufferAttribute[]>).tangent = [
        new Float32BufferAttribute(new Float32Array([9, 9, 9, 9, 9, 9, 9, 9, 9]), 3),
      ];
      const colPacked = packGeometryVertices(colGeo, false, 'triangle-list', undefined, 0, false);
      const colStaging = new Float32Array(colPacked.vertices);
      const colBase = morphBaseVertices(colStaging, 12, colPacked.vertexCount);
      applyMorphTargetsToStaging(colGeo, [1.0], colBase, colStaging, 12, colPacked.vertexCount);
      expect(colStaging[8]).toBeCloseTo(0.2, 5);
      expect(colStaging[11]).toBeCloseTo(3.5, 5);

      // RGBA color morph target blends alpha and encodes 3 + clamp(alpha, 0, 1)
      const colMorphGeo = makeTriangleGeometry();
      colMorphGeo.setAttribute(
        'color',
        new BufferAttribute(new Float32Array([0.2, 0.4, 0.6, 0.2, 0, 0, 0, 1, 0, 0, 0, 1]), 4),
      );
      colMorphGeo.morphTargetsRelative = true;
      colMorphGeo.morphAttributes.color = [
        new Float32BufferAttribute(
          new Float32Array([0.4, 0.2, 0.0, 0.6, 0, 0, 0, 0, 0, 0, 0, 0]),
          4,
        ),
      ];
      const cmPacked = packGeometryVertices(
        colMorphGeo,
        false,
        'triangle-list',
        undefined,
        0,
        false,
      );
      const cmStaging = new Float32Array(cmPacked.vertices);
      const cmBase = morphBaseVertices(cmStaging, 12, cmPacked.vertexCount);
      applyMorphTargetsToStaging(colMorphGeo, [0.5], cmBase, cmStaging, 12, cmPacked.vertexCount);
      expect(cmStaging[8]).toBeCloseTo(0.4, 5);
      expect(cmStaging[9]).toBeCloseTo(0.5, 5);
      expect(cmStaging[11]).toBeCloseTo(3.5, 5);
    });
  });

  describe('DTL-P1-3: unified #4869 shadow caster sidedness across standard, alpha-mapped, and TSL materials', () => {
    it.each([
      [FrontSide, null, false, 'front'],
      [BackSide, null, false, 'back'],
      [DoubleSide, null, false, 'none'],
      [FrontSide, undefined, false, 'front'],
      [FrontSide, FrontSide, false, 'back'],
      [FrontSide, BackSide, false, 'front'],
      [FrontSide, DoubleSide, false, 'none'],
      [BackSide, FrontSide, false, 'back'],
      [FrontSide, null, true, 'back'],
      [BackSide, null, true, 'front'],
      [DoubleSide, null, true, 'none'],
      [FrontSide, FrontSide, true, 'front'],
    ] as const)('resolves unified shadowCullMode for side=%s shadowSide=%s mirrored=%s -> %s', (side, shadowSide, mirrored, expected) => {
      const mat = new MeshStandardMaterial({ side });
      mat.shadowSide = shadowSide as typeof mat.shadowSide;
      expect(resolveMaterialShadowCullMode(mat, mirrored)).toBe(expected);
    });

    it('registers identical shadow caster cullMode across standard, alphaMap, and TSL custom shadow materials', () => {
      const h = createRecordingRenderer(true);
      const cache = new ThreeDirectAssetCache(h.renderer);
      const geo = makeTriangleGeometry();
      const alphaTex = new DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      alphaTex.needsUpdate = true;

      const cases = [
        { side: FrontSide, shadowSide: null, expected: 'front' },
        { side: BackSide, shadowSide: null, expected: 'back' },
        { side: DoubleSide, shadowSide: null, expected: 'none' },
        { side: FrontSide, shadowSide: FrontSide, expected: 'back' },
        { side: FrontSide, shadowSide: BackSide, expected: 'front' },
        { side: FrontSide, shadowSide: DoubleSide, expected: 'none' },
      ] as const;

      for (const tc of cases) {
        // 1. Standard material
        const stdMat = new MeshStandardMaterial({ side: tc.side, shadowSide: tc.shadowSide });
        const stdEntry = cache.ensureMaterial(stdMat, false, 'triangle-list');
        if (tc.side === DoubleSide && tc.shadowSide === null) {
          // Ordinary DoubleSide uses default shadow pipeline inheriting material cullMode='none'
          expect(stdEntry?.customShadowShaderKey).toBeUndefined();
          expect(stdEntry?.cullMode).toBe('none');
          expect(stdEntry?.shadowCullMode).toBe('none');
        } else {
          expect(stdEntry?.customShadowShaderKey).toBeDefined();
          expect(h.registeredShaders.get(stdEntry?.customShadowShaderKey ?? '')?.cullMode).toBe(
            tc.expected,
          );
        }

        // 2. Alpha-mapped material
        const alphaMat = new MeshStandardMaterial({
          side: tc.side,
          shadowSide: tc.shadowSide,
          alphaMap: alphaTex,
          alphaTest: 0.5,
        });
        const alphaEntry = cache.ensureMaterial(alphaMat, false, 'triangle-list');
        expect(alphaEntry?.customShadowShaderKey).toBeDefined();
        expect(h.registeredShaders.get(alphaEntry?.customShadowShaderKey ?? '')?.cullMode).toBe(
          tc.expected,
        );

        // 3. Custom TSL shadow material (positionNode triggers custom shadow WGSL)
        const tslMat = new MeshStandardNodeMaterial({
          side: tc.side,
          shadowSide: tc.shadowSide,
          alphaTest: 0.4,
        });
        tslMat.positionNode = positionLocal.add(vec3(0.1, 0, 0));
        const tslEntry = cache.ensureMaterial(tslMat, false, 'triangle-list', geo);
        expect(tslEntry?.customShadowShaderKey).toBeDefined();
        expect(tslEntry?.customShadowShaderKey).toContain(`:${tc.expected}`);
        expect(h.registeredShaders.get(tslEntry?.customShadowShaderKey ?? '')?.cullMode).toBe(
          tc.expected,
        );
      }

      // Dynamic shadowSide mutation + mirrored transform on a single TSL material must not collide
      const dynTsl = new MeshStandardNodeMaterial({ side: FrontSide, shadowSide: null });
      dynTsl.positionNode = positionLocal.add(vec3(0.2, 0, 0));
      const eNull = cache.ensureMaterial(dynTsl, false, 'triangle-list', geo, false);
      const eMirrored = cache.ensureMaterial(dynTsl, false, 'triangle-list', geo, true);
      expect(h.registeredShaders.get(eNull?.customShadowShaderKey ?? '')?.cullMode).toBe('front');
      expect(h.registeredShaders.get(eMirrored?.customShadowShaderKey ?? '')?.cullMode).toBe(
        'back',
      );
      expect(eNull?.customShadowShaderKey).not.toBe(eMirrored?.customShadowShaderKey);

      dynTsl.shadowSide = FrontSide;
      dynTsl.needsUpdate = true;
      cache.beginFrameEpoch();
      const eExplicitFront = cache.ensureMaterial(dynTsl, false, 'triangle-list', geo, false);
      expect(h.registeredShaders.get(eExplicitFront?.customShadowShaderKey ?? '')?.cullMode).toBe(
        'back',
      );
      expect(eExplicitFront?.customShadowShaderKey).not.toBe(eNull?.customShadowShaderKey);
    });
  });
});
