import { OP_SET_DRAW_PARAMS, SceneDeltaWriter } from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  BackSide,
  BufferGeometry,
  Color,
  CompressedArrayTexture,
  CustomBlending,
  DataTexture,
  DataUtils,
  DoubleSide,
  Float32BufferAttribute,
  MeshBasicMaterial,
  NormalBlending,
  OrthographicCamera,
  PerspectiveCamera,
  RedFormat,
  RGBA_S3TC_DXT1_Format,
  Scene,
  SRGBColorSpace,
  Texture,
  WebGLCoordinateSystem,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { extractDirectCameraInput } from '../direct/direct-camera-env';
import { blurCubemapBaseHalfFaces } from '../direct/direct-cube-capture';
import {
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  ShaderChunk,
  ShaderLib,
  WebGLRenderer,
} from '../index';
import {
  attribute,
  cameraPosition,
  int,
  ivec2,
  positionLocal,
  positionWorld,
  texture,
  textureLoad,
  uniform,
  uv,
} from '../tsl';

describe('direct-kernel Three.js compatibility regressions', () => {
  it('exports ShaderChunk and ShaderLib from @forgeax/engine-three', () => {
    expect(typeof ShaderChunk.lights_pars_begin).toBe('string');
    expect(typeof ShaderChunk.shadowmap_pars_fragment).toBe('string');
    expect(typeof ShaderLib.physical.fragmentShader).toBe('string');
    expect(typeof ShaderLib.standard.vertexShader).toBe('string');
  });

  it('exposes WebGLRenderer.extensions and compile / compileAsync', async () => {
    const renderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    try {
      expect(renderer.extensions.has('EXT_color_buffer_float')).toBe(true);
      expect(renderer.extensions.has('EXT_color_buffer_half_float')).toBe(true);
      expect(renderer.extensions.has('WEBGL_depth_texture')).toBe(true);
      expect(renderer.extensions.has('NON_EXISTENT_EXTENSION')).toBe(false);
      expect(renderer.extensions.get('EXT_color_buffer_float')).toEqual({});
      expect(renderer.extensions.get('NON_EXISTENT_EXTENSION')).toBeNull();
      const scene = new Scene();
      const camera = new PerspectiveCamera(60, 1, 0.1, 100);
      expect(renderer.compile(scene, camera)).toBeInstanceOf(Set);
      await expect(renderer.compileAsync(scene, camera)).resolves.toBeUndefined();
    } finally {
      await renderer.dispose();
    }
  });

  it('extractDirectCameraInput remaps WebGL Z without mutating caller camera coordinateSystem or projectionMatrix', () => {
    const cam = new OrthographicCamera(-3, 3, 3, -3, 0, 16);
    expect(cam.coordinateSystem).toBe(WebGLCoordinateSystem);
    const originalProj = [...cam.projectionMatrix.elements];

    const viewProjOut = new Float32Array(16);
    const input = extractDirectCameraInput(cam, new Scene(), viewProjOut, {
      clearColor: new Color(0, 0, 0),
      clearAlpha: 1,
      toneMapping: 0,
      toneMappingExposure: 1,
      isRenderTarget: true,
    });

    expect(cam.coordinateSystem).toBe(WebGLCoordinateSystem);
    expect(Array.from(cam.projectionMatrix.elements)).toEqual(Array.from(originalProj));
    // Remaps WebGL [-1, 1] -> WebGPU [0, 1] -> Reverse-Z [1, 0]: z_rev = 0.5 * w - 0.5 * z_webgl.
    expect(input.proj?.[10]).toBeCloseTo(
      0.5 * (originalProj[11] ?? 0) - 0.5 * (originalProj[10] ?? 0),
      6,
    );
    expect(input.proj?.[14]).toBeCloseTo(
      0.5 * (originalProj[15] ?? 0) - 0.5 * (originalProj[14] ?? 0),
      6,
    );
  });

  it('validates PMREMGenerator.fromScene sigma and blurs HDR cubemap faces when sigma > 0', async () => {
    const renderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    try {
      const pmrem = new PMREMGenerator(renderer);
      const envScene = new Scene();
      expect(() => pmrem.fromScene(envScene, -0.01)).toThrow(/sigma/);
      expect(() => pmrem.fromScene(envScene, Number.NaN)).toThrow(/sigma/);
      pmrem.dispose();
    } finally {
      await renderer.dispose();
    }

    const size = 8;
    const faceStride = size * size * 4;
    const cubeU16 = new Uint16Array(faceStride * 6);
    const oneHalf = DataUtils.toHalfFloat(1.0);
    for (let f = 0; f < 6; f++) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const idx = f * faceStride + (y * size + x) * 4;
          const v = x < size / 2 ? oneHalf : 0;
          cubeU16[idx] = v;
          cubeU16[idx + 1] = v;
          cubeU16[idx + 2] = v;
          cubeU16[idx + 3] = oneHalf;
        }
      }
    }
    blurCubemapBaseHalfFaces(cubeU16, size, 0.25);
    const midRow = size >> 1;
    const leftEdge = DataUtils.fromHalfFloat(cubeU16[(midRow * size + 3) * 4] ?? 0);
    const rightEdge = DataUtils.fromHalfFloat(cubeU16[(midRow * size + 4) * 4] ?? 0);
    expect(leftEdge).toBeLessThan(0.95);
    expect(leftEdge).toBeGreaterThan(0.45);
    expect(rightEdge).toBeGreaterThan(0.05);
    expect(rightEdge).toBeLessThan(0.55);
  });

  it('rebinds a TSL material when a render target replaces the GPU texture behind its attachment (#5600)', () => {
    const ensureMaterialCalls: Record<string, unknown>[] = [];
    const registerShaderCalls: string[] = [];
    let nextMatId = 1;
    const stubRenderer = {
      supportsScene4Bgl: true,
      registerCustomShader(key: string) {
        registerShaderCalls.push(key);
        return { ok: true, value: registerShaderCalls.length };
      },
      ensureMaterial(input: Record<string, unknown>) {
        ensureMaterialCalls.push(input);
        return { ok: true, value: nextMatId++ };
      },
      ensureMaterialWithParams(input: Record<string, unknown>) {
        ensureMaterialCalls.push(input);
        return { ok: true, value: nextMatId++ };
      },
      updateMaterialParams() {
        return { ok: true, value: undefined };
      },
      ensureTexture() {
        return { ok: true, value: 1 };
      },
      getSamplerId() {
        return undefined;
      },
      getMaterialRecord() {
        return { queue: 2000, transparent: false, masked: false };
      },
      ensureSampler() {
        return { ok: true, value: 1 };
      },
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
      registerExternalTexture() {},
      unregisterExternalTexture() {},
    };

    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const attachment = new Texture();
    const material = new MeshBasicNodeMaterial();
    material.colorNode = texture(attachment, uv());
    cache.bindRenderTargetTexture(attachment, 1 as never);
    const first = cache.ensureMaterial(material, false);
    const shaderCountAfterFirst = registerShaderCalls.length;

    cache.bindRenderTargetTexture(new Texture(), 2 as never);
    cache.beginFrameEpoch();
    expect(cache.ensureMaterial(material, false)).toBe(first);
    expect(ensureMaterialCalls).toHaveLength(1);

    cache.unbindRenderTargetTexture(attachment);
    cache.bindRenderTargetTexture(attachment, 3 as never);
    cache.beginFrameEpoch();
    expect(cache.ensureMaterial(material, false)?.materialId).not.toBe(first?.materialId);
    expect(ensureMaterialCalls).toHaveLength(2);
    expect(ensureMaterialCalls[1]?.baseColorTextureKey).not.toBe(
      ensureMaterialCalls[0]?.baseColorTextureKey,
    );
    expect(registerShaderCalls).toHaveLength(shaderCountAfterFirst);
    expect(registerShaderCalls.filter((k) => k.startsWith('three-wgsl-surface:'))).toHaveLength(1);
  });

  it('skips dead cameraPosition extraParams uploads while still uploading real uniform changes', () => {
    let nextMatId = 200;
    let updateExtraCalls = 0;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureMaterial(spec: { key: string }) {
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 1000 });
        return { ok: true, value: id };
      },
      updateMaterialExtraParams() {
        updateExtraCalls += 1;
        return true;
      },
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const cam = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    cam.position.set(1, 2, 3);
    cam.updateMatrixWorld();
    const uTint = uniform(new Color(1, 0.5, 0.25));
    const mat = new MeshBasicNodeMaterial();
    mat.colorNode = cameraPosition.sub(positionWorld).normalize().mul(uTint);

    cache.beginFrameEpoch();
    cache.setFrameTime(0, cam, 1280, 720);
    const entry = cache.ensureMaterial(mat, false);
    expect(entry).toBeDefined();
    expect(updateExtraCalls).toBe(0);

    // Moving the camera must NOT dirty extraParams because cameraPosition reads u_view directly.
    cam.position.set(42, 17, -9);
    cam.updateMatrixWorld();
    cache.beginFrameEpoch();
    cache.setFrameTime(0.016, cam, 1280, 720);
    expect(cache.ensureMaterial(mat, false)).toBe(entry);
    expect(updateExtraCalls).toBe(0);

    // Mutating a real uniform in the same group still triggers updateMaterialExtraParams.
    uTint.value.setRGB(0.2, 0.8, 0.4);
    cache.beginFrameEpoch();
    cache.setFrameTime(0.032, cam, 1280, 720);
    expect(cache.ensureMaterial(mat, false)).toBe(entry);
    expect(updateExtraCalls).toBe(1);
  });

  it('shares TSL material entries across geometries with unbound custom attrs and isolates bound ones', () => {
    let nextMatId = 300;
    let ensureCalls = 0;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureMaterial(spec: { key: string }) {
        ensureCalls += 1;
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 1000 });
        return { ok: true, value: id };
      },
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const makeGeo = () => {
      const g = new BufferGeometry();
      g.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      g.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
      g.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
      g.setAttribute('aExtra', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));
      return g;
    };
    const geoA = makeGeo();
    const geoB = makeGeo();
    const cache = new ThreeDirectAssetCache(stubRenderer as never);

    const sharedMat = new MeshBasicNodeMaterial();
    sharedMat.colorNode = uv().xyy;
    const sharedA = cache.ensureMaterial(sharedMat, false, 'triangle-list', geoA);
    const sharedB = cache.ensureMaterial(sharedMat, false, 'triangle-list', geoB);
    expect(sharedA).toBeDefined();
    expect(sharedB).toBe(sharedA);
    expect(ensureCalls).toBe(1);

    const boundMat = new MeshBasicNodeMaterial();
    boundMat.colorNode = attribute('aExtra', 'vec3');
    const boundA = cache.ensureMaterial(boundMat, false, 'triangle-list', geoA);
    const boundB = cache.ensureMaterial(boundMat, false, 'triangle-list', geoB);
    expect(boundA).toBeDefined();
    expect(boundB).toBeDefined();
    expect(boundB?.materialId).not.toBe(boundA?.materialId);
    expect(ensureCalls).toBe(3);
  });

  it('encodes only tail rows when SceneInstanceParams.startIndex is specified', () => {
    const writer = new SceneDeltaWriter(1024);
    writer.reset(1, 1, 0, 0);
    const rows = [
      { objectId: 10 as never, skinSlot: 0 },
      { objectId: 11 as never, skinSlot: 0 },
      { objectId: 12 as never, skinSlot: 0 },
      { objectId: 13 as never, skinSlot: 0 },
    ];
    writer.setInstanceParams([{ rows, colors: undefined, instanceIndices: true, startIndex: 2 }]);
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getUint32(64, true)).toBe(OP_SET_DRAW_PARAMS);
    expect(dv.getUint32(68, true)).toBe(2);
    expect(dv.getUint32(72, true)).toBe(12);
    expect(dv.getFloat32(72 + 20, true)).toBe(2);
    expect(dv.getUint32(72 + 36, true)).toBe(13);
    expect(dv.getFloat32(72 + 36 + 20, true)).toBe(3);
  });

  it('preserves early UniformsGroup color floats when a later dead mat4 is pruned', () => {
    let uploadedExtra: Float32Array | undefined;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureMaterial(spec: { key: string; extraParams?: Float32Array }) {
        uploadedExtra = spec.extraParams ? new Float32Array(spec.extraParams) : undefined;
        materialRecords.set(spec.key, { materialId: 400, queue: 1000 });
        return { ok: true, value: 400 };
      },
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const tex = new Texture();
    const mat = new MeshStandardNodeMaterial({ color: new Color(0.75, 0.5, 0.25) });
    mat.colorNode = texture(tex, uv()).rgb.mul(uniform(new Color(0.8, 0.4, 0.2)));
    const entry = cache.ensureMaterial(mat, false);
    expect(entry).toBeDefined();
    expect(uploadedExtra).toBeDefined();
    const extra = uploadedExtra as Float32Array;
    // Before fixing lazy UniformsGroup.byteLength ordering, a dead mat4 had item.offset=0
    // and masked floats 0..15, zeroing out the leading color uniforms.
    const hasExpectedColor = Array.from(extra).some(
      (v, i) =>
        Math.abs(v - 0.8) < 1e-3 &&
        Math.abs((extra[i + 1] ?? 0) - 0.4) < 1e-3 &&
        Math.abs((extra[i + 2] ?? 0) - 0.2) < 1e-3,
    );
    expect(hasExpectedColor).toBe(true);
  });

  it('re-uploads and rebinds a material texture when the texture is disposed and reused', () => {
    let nextTexId = 1;
    let nextMatId = 100;
    const removedTextures: string[] = [];
    const boundBaseColors: (string | undefined)[] = [];
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureMaterial(spec: { key: string; baseColorTextureKey?: string }) {
        const materialId = nextMatId++;
        boundBaseColors.push(spec.baseColorTextureKey);
        materialRecords.set(spec.key, { materialId, queue: 2000 });
        return { ok: true, value: materialId };
      },
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureTexture: () => ({ ok: true, value: nextTexId++ }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      removeMaterial() {},
      removeTexture(key: string) {
        removedTextures.push(key);
      },
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const tex = new DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    const mat = new MeshBasicMaterial({ map: tex });

    cache.beginFrameEpoch();
    const first = cache.ensureMaterial(mat, false);
    expect(first).toBeDefined();
    expect(first?.textures.mapTex?.textureId).toBe(1);

    tex.dispose();
    expect(removedTextures.length).toBe(1);

    cache.beginFrameEpoch();
    const second = cache.ensureMaterial(mat, false);
    expect(second).toBeDefined();
    expect(second?.materialId).not.toBe(first?.materialId);
    expect(second?.textures.mapTex?.textureId).toBe(2);
    expect(boundBaseColors.length).toBe(2);
    expect(boundBaseColors[1]).not.toBe(boundBaseColors[0]);
    expect(boundBaseColors[0]).toBe(removedTextures[0]);
  });

  it('uploads CompressedArrayTexture with arrayLayerCount and compiles texture_2d_array<f32> custom layout', () => {
    const uploadedTextures: Array<{
      readonly key: string;
      readonly width: number;
      readonly height: number;
      readonly format?: string;
      readonly mipLevelCount?: number;
      readonly arrayLayerCount?: number;
      readonly byteLength: number;
    }> = [];
    let registeredLayout:
      | readonly { binding: number; visibility: string; kind: string }[]
      | undefined;
    let registeredWgsl = '';
    let boundCustom: readonly { binding: number; kind: string; textureKey?: string }[] | undefined;
    let nextTexId = 10;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureTexture(spec: {
        key: string;
        width: number;
        height: number;
        data: Uint8Array;
        format?: string;
        mipLevelCount?: number;
        arrayLayerCount?: number;
      }) {
        const id = nextTexId++;
        uploadedTextures.push({
          key: spec.key,
          width: spec.width,
          height: spec.height,
          format: spec.format,
          mipLevelCount: spec.mipLevelCount,
          arrayLayerCount: spec.arrayLayerCount,
          byteLength: spec.data.byteLength,
        });
        return { ok: true, value: id };
      },
      registerCustomShader(
        _key: string,
        wgsl: string,
        opts?: {
          readonly customMaterialLayout?: readonly {
            binding: number;
            visibility: string;
            kind: string;
          }[];
        },
      ) {
        if (!registeredWgsl) {
          registeredWgsl = wgsl;
          registeredLayout = opts?.customMaterialLayout;
        }
        return { ok: true, value: 1 };
      },
      ensureMaterial(spec: {
        key: string;
        customBindings?: readonly { binding: number; kind: string; textureKey?: string }[];
      }) {
        boundCustom = spec.customBindings;
        materialRecords.set(spec.key, { materialId: 500, queue: 1000 });
        return { ok: true, value: 500 };
      },
      ensureSampler: () => ({ ok: true, value: 1 }),
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    // 8x8 BC1 texture array with 2 mips (8x8 = 32B/layer, 4x4 = 8B/layer) and 4 layers.
    const backing = new Uint8Array(32 * 4 + 8 * 4);
    const mip0 = new Uint8Array(backing.buffer, 0, 32 * 4);
    const mip1 = new Uint8Array(backing.buffer, 32 * 4, 8 * 4);
    const arrTex = new CompressedArrayTexture(
      [
        { data: mip0, width: 8, height: 8 },
        { data: mip1, width: 4, height: 4 },
      ],
      8,
      8,
      4,
      RGBA_S3TC_DXT1_Format,
    );
    arrTex.colorSpace = SRGBColorSpace;
    const hiddenTex = new DataTexture(new Uint8Array(16), 16, 1, RedFormat);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    geo.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    geo.setAttribute('tl', new Float32BufferAttribute([0, 1, 2], 1));
    geo.setAttribute('gi', new Float32BufferAttribute([0, 1, 2], 1));

    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = texture(arrTex, uv()).depth(attribute('tl', 'float'));
    const off = textureLoad(hiddenTex, ivec2(int(attribute('gi', 'float')), int(0))).r;
    mat.positionNode = positionLocal.mul(off.oneMinus());

    const entry = cache.ensureMaterial(mat, false, 'triangle-list', geo);
    expect(entry).toBeDefined();

    const arrUpload = uploadedTextures.find((t) => t.format === 'bc1-rgba-unorm-srgb');
    expect(arrUpload).toBeDefined();
    expect(arrUpload?.arrayLayerCount).toBe(4);
    expect(arrUpload?.mipLevelCount).toBe(2);
    expect(arrUpload?.byteLength).toBe(backing.byteLength);

    expect(registeredWgsl).toContain('texture_2d_array<f32>');
    const arrayLayoutEntry = registeredLayout?.find((e) => e.kind === 'texture-2d-array');
    expect(arrayLayoutEntry).toBeDefined();
    const arrayBind = boundCustom?.find((b) => b.binding === arrayLayoutEntry?.binding);
    expect(arrayBind?.kind).toBe('texture');
    expect(arrayBind?.textureKey).toBe(arrUpload?.key);
  });

  it('caches per-geometry cullOverride TSL materials across frames without recompiling or leaking', () => {
    let ensureMaterialCount = 0;
    let registerShaderCount = 0;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    let nextMatId = 600;
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      registerCustomShader() {
        registerShaderCount += 1;
        return { ok: true, value: registerShaderCount };
      },
      ensureMaterial(spec: { key: string }) {
        ensureMaterialCount += 1;
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 3000 });
        return { ok: true, value: id };
      },
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const makeGeo = (tlVal: number) => {
      const geo = new BufferGeometry();
      geo.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      geo.setAttribute('tl', new Float32BufferAttribute([tlVal, tlVal, tlVal], 1));
      return geo;
    };
    const geo1 = makeGeo(0);
    const geo2 = makeGeo(1);
    const mat = new MeshStandardNodeMaterial({ transparent: true });
    mat.colorNode = attribute('tl', 'float');

    // Frame 1: two geometries sharing one double-sided transparent custom-attr TSL material.
    const f1g1Front = cache.ensureMaterial(mat, false, 'triangle-list', geo1, false, 'front');
    const f1g1Back = cache.ensureMaterial(mat, false, 'triangle-list', geo1, false, 'back');
    const f1g2Front = cache.ensureMaterial(mat, false, 'triangle-list', geo2, false, 'front');
    const f1g2Back = cache.ensureMaterial(mat, false, 'triangle-list', geo2, false, 'back');
    expect(f1g1Front).toBeDefined();
    expect(f1g1Back).toBeDefined();
    expect(f1g2Front).toBeDefined();
    expect(f1g2Back).toBeDefined();
    expect(f1g1Front?.materialId).not.toBe(f1g1Back?.materialId);
    expect(f1g1Front?.materialId).not.toBe(f1g2Front?.materialId);
    const createdAfterFrame1 = ensureMaterialCount;
    const shadersAfterFrame1 = registerShaderCount;

    // Frame 2: zero new material allocations and zero shader recompiles.
    cache.beginFrameEpoch();
    expect(cache.ensureMaterial(mat, false, 'triangle-list', geo1, false, 'front')).toBe(f1g1Front);
    expect(cache.ensureMaterial(mat, false, 'triangle-list', geo1, false, 'back')).toBe(f1g1Back);
    expect(cache.ensureMaterial(mat, false, 'triangle-list', geo2, false, 'front')).toBe(f1g2Front);
    expect(cache.ensureMaterial(mat, false, 'triangle-list', geo2, false, 'back')).toBe(f1g2Back);
    expect(ensureMaterialCount).toBe(createdAfterFrame1);
    expect(registerShaderCount).toBe(shadersAfterFrame1);
  });

  it('propagates TSL uniform mutations to all per-geometry entries while skipping redundant uploads on static frames', () => {
    let ensureMaterialCount = 0;
    const extraUpdates: Array<{ key: string; snapshot: number[] }> = [];
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    let nextMatId = 900;
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureMaterial(spec: { key: string }) {
        ensureMaterialCount += 1;
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 2000 });
        return { ok: true, value: id };
      },
      updateMaterialExtraParams(key: string, params: Float32Array) {
        extraUpdates.push({ key, snapshot: Array.from(params) });
        return true;
      },
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const makeGeo = (v: number) => {
      const geo = new BufferGeometry();
      geo.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      geo.setAttribute('tl', new Float32BufferAttribute([v, v, v], 1));
      return geo;
    };
    const geos = [makeGeo(0), makeGeo(1), makeGeo(2)];
    const uBoost = uniform(1.5);
    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = attribute('tl', 'float').mul(uBoost);

    // Frame 1: register all 3 per-geometry entries
    const entries = geos.map((g) => cache.ensureMaterial(mat, false, 'triangle-list', g));
    expect(entries.every((e) => e !== undefined)).toBe(true);
    const createdF1 = ensureMaterialCount;

    // Frame 2 & Frame 3 (static uniform): 0 extra-param uploads, 0 re-registrations
    cache.beginFrameEpoch();
    for (let i = 0; i < geos.length; i++) {
      expect(cache.ensureMaterial(mat, false, 'triangle-list', geos[i])).toBe(entries[i]);
    }
    cache.beginFrameEpoch();
    for (let i = 0; i < geos.length; i++) {
      expect(cache.ensureMaterial(mat, false, 'triangle-list', geos[i])).toBe(entries[i]);
    }
    expect(extraUpdates.length).toBe(0);
    expect(ensureMaterialCount).toBe(createdF1);

    // Frame 4: mutate uniform -> all 3 per-geometry entries update with new value
    uBoost.value = 3.25;
    cache.beginFrameEpoch();
    for (let i = 0; i < geos.length; i++) {
      expect(cache.ensureMaterial(mat, false, 'triangle-list', geos[i])).toBe(entries[i]);
    }
    expect(extraUpdates.length).toBe(3);
    expect(extraUpdates.every((u) => u.snapshot.some((v) => Math.abs(v - 3.25) < 1e-5))).toBe(true);

    // Frame 5 (static again): 0 extra-param uploads
    extraUpdates.length = 0;
    cache.beginFrameEpoch();
    for (let i = 0; i < geos.length; i++) {
      expect(cache.ensureMaterial(mat, false, 'triangle-list', geos[i])).toBe(entries[i]);
    }
    expect(extraUpdates.length).toBe(0);
  });

  it('detects structural blend, stencil, cull, and depth-write mutations via zero-alloc path', () => {
    let ensureMaterialCount = 0;
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    let nextMatId = 1200;
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      registerCustomShader: () => ({ ok: true, value: 1 }),
      ensureMaterial(spec: { key: string }) {
        ensureMaterialCount += 1;
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 2000 });
        return { ok: true, value: id };
      },
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);
    const mat = new MeshBasicMaterial({ color: 0xffffff });
    const e0 = cache.ensureMaterial(mat, false);
    expect(e0).toBeDefined();
    expect(ensureMaterialCount).toBe(1);

    // Unchanged frame -> exact reuse
    cache.beginFrameEpoch();
    expect(cache.ensureMaterial(mat, false)).toBe(e0);
    expect(ensureMaterialCount).toBe(1);

    // Each structural mutation must re-register
    const mutations: Array<() => void> = [
      () => {
        mat.transparent = true;
      },
      () => {
        mat.blending = AdditiveBlending;
      },
      () => {
        mat.blending = CustomBlending;
      },
      () => {
        mat.blending = NormalBlending;
        mat.transparent = false;
      },
      () => {
        mat.stencilWrite = true;
        mat.stencilRef = 2;
      },
      () => {
        mat.stencilRef = 5;
      },
      () => {
        mat.stencilWrite = false;
      },
      () => {
        mat.side = BackSide;
      },
      () => {
        mat.side = DoubleSide;
      },
      () => {
        mat.depthWrite = false;
      },
      () => {
        mat.alphaTest = 0.5;
      },
    ];
    let expectedCount = 1;
    for (const mutate of mutations) {
      mutate();
      cache.beginFrameEpoch();
      cache.ensureMaterial(mat, false);
      expectedCount += 1;
      expect(ensureMaterialCount).toBe(expectedCount);
    }
  });
});
