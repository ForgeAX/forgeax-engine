import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  BuiltinResources,
  ChangedShadowBoundsTracker,
  computeFallbackTargetCascades,
  computePointShadowFaceMatricesReverseZ,
  computeSpotShadowMatrixReverseZ,
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
  extractFrustumPlanes,
  extractReverseZShadowFrustumPlanes,
  FALLBACK_SCENE_UBO_FLOATS,
  KernelTypedShadowArrayCache,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  MAX_FALLBACK_LIGHTS,
  packFallbackSceneUniform,
  resolveTypedShadowArrayShapes,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  FrameRecorder,
  SCENE_EXTRA_SLOT_PLANAR_REFLECTION,
  SCENE_EXTRA_SLOT_SHADOW_CSM,
  SCENE_EXTRA_SLOT_SHADOW_POINT,
  SCENE_EXTRA_SLOT_SHADOW_SPOT,
} from '../command-stream.js';
import {
  type KernelOwnedAssetApi,
  type KernelShaderProgramDesc,
  packTransparentSortConfigBits,
  SORT_CONFIG_ENTITY_ORDER_FIRST,
  TRANSPARENT_SORT_MODE_DISTANCE,
  TRANSPARENT_SORT_MODE_LAYER_Y,
  TRANSPARENT_SORT_MODE_LAYER_YZ,
  TRANSPARENT_SORT_MODE_LAYER_Z,
} from '../contract.js';
import { ok } from '../errors.js';
import type { BufferId, ShaderProgramId, TextureId } from '../handles.js';
import {
  KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS,
  KernelClusterLightingBuilder,
} from '../pipeline/cluster-lighting.js';
import { type RawWasmWgpuKernel, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function projectZ(vp: Float32Array, x: number, y: number, z: number): number {
  const cz =
    (vp[2] as number) * x + (vp[6] as number) * y + (vp[10] as number) * z + (vp[14] as number);
  const cw =
    (vp[3] as number) * x + (vp[7] as number) * y + (vp[11] as number) * z + (vp[15] as number);
  return cz / cw;
}

describe('Stream D1: TransparentSortConfig bits, Reverse-Z shadows, typed shadow cache, RectArea fallback & Wave D kernel ops', () => {
  it('encodes all 4 TransparentSortConfig modes and renderOrderFirst bit-compatibly with Rust kernel-core', () => {
    const zBits = packTransparentSortConfigBits(TRANSPARENT_SORT_MODE_LAYER_Z, 1.0);
    expect(zBits & 0x7).toBe(1);
    expect((zBits & SORT_CONFIG_ENTITY_ORDER_FIRST) !== 0).toBe(true);

    const yBits = packTransparentSortConfigBits(TRANSPARENT_SORT_MODE_LAYER_Y, 1.0);
    expect(yBits & 0x7).toBe(2);
    expect((yBits & SORT_CONFIG_ENTITY_ORDER_FIRST) !== 0).toBe(true);

    const yzBits = packTransparentSortConfigBits(TRANSPARENT_SORT_MODE_LAYER_YZ, 0.5);
    expect(yzBits & 0x7).toBe(3);
    expect((yzBits & SORT_CONFIG_ENTITY_ORDER_FIRST) !== 0).toBe(true);
    expect(((yzBits >>> 16) << 16) >> 16).toBe(512); // 0.5 * 1024

    const distBits = packTransparentSortConfigBits(TRANSPARENT_SORT_MODE_DISTANCE, 1.0, true);
    expect(distBits & 0x7).toBe(4);
    expect((distBits & SORT_CONFIG_ENTITY_ORDER_FIRST) !== 0).toBe(true);

    const legacyDistBits = packTransparentSortConfigBits(
      TRANSPARENT_SORT_MODE_DISTANCE,
      1.0,
      false,
    );
    expect(legacyDistBits & 0x7).toBe(4);
    expect((legacyDistBits & SORT_CONFIG_ENTITY_ORDER_FIRST) !== 0).toBe(false);
  });

  it('computes Reverse-Z [1, 0] ortho CSM cascades and admits upstream blockers via 5-plane culling', () => {
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 3, 12], [0, 0, 0], [0, 1, 0], view);
    kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 80, proj);
    kernelMat4Multiply(proj, view, viewProj);
    const camera: KernelStandardCameraInput = {
      view,
      proj,
      viewProj,
      position: [0, 3, 12],
      near: 0.1,
      far: 80,
      fov: Math.PI / 3,
      aspect: 16 / 9,
    };
    const light: KernelStandardLightInput = {
      id: 1,
      kind: 'directional',
      direction: [0, -1, 0],
      color: [1, 1, 1],
      intensity: 3,
      castShadow: true,
      cascadeCount: 2,
      shadowDistance: 40,
    };

    const cascadeVps = [new Float32Array(16), new Float32Array(16)];
    const cascadeCullVps = [new Float32Array(16), new Float32Array(16)];
    const camPos: [number, number, number][] = [
      [0, 0, 0],
      [0, 0, 0],
    ];
    const masks = new Uint32Array(2);
    const ubos = [new Float32Array(40), new Float32Array(40)];
    const retained = createCsmRetainedState();
    const scratch = createTexelSnappedCsmScratch();

    const okFit = computeTexelSnappedCascades(
      camera,
      light,
      0,
      -1,
      0,
      1024,
      2,
      cascadeVps,
      cascadeCullVps,
      camPos,
      masks,
      ubos,
      retained,
      scratch,
    );
    expect(okFit).toBe(true);

    // Light shines straight down (-Y): higher Y is closer to the light (Reverse-Z closer -> LARGER z_ndc!).
    const vp0 = cascadeVps[0] as Float32Array;
    const zHigh = projectZ(vp0, 0, 20, 0);
    const zLow = projectZ(vp0, 0, -5, 0);
    expect(zHigh).toBeGreaterThan(zLow);
    expect(zHigh).toBeLessThanOrEqual(1.0);
    expect(zLow).toBeGreaterThanOrEqual(0.0);

    // 5-plane Reverse-Z directional frustum admits an upstream blocker far above the near plane (+5000 Y)
    // while still rejecting a box far below the far plane (-5000 Y).
    const planes5 = new Float32Array(24);
    extractReverseZShadowFrustumPlanes(vp0, planes5, true);
    expect(planes5[20]).toBe(0);
    expect(planes5[21]).toBe(0);
    expect(planes5[22]).toBe(0);
    expect(planes5[23]).toBe(1);

    const upstream = new ChangedShadowBoundsTracker();
    upstream.recordBox(-1, 4999, -1, 1, 5001, 1);
    expect(upstream.intersectsFrustum(planes5)).toBe(true);

    const downstream = new ChangedShadowBoundsTracker();
    downstream.recordBox(-1, -5001, -1, 1, -4999, 1);
    expect(downstream.intersectsFrustum(planes5)).toBe(false);

    // Fallback target cascades also produce Reverse-Z [1, 0] depth.
    const fbVps = [new Float32Array(16)];
    const fbPos: [number, number, number][] = [[0, 0, 0]];
    const fbUbos = [new Float32Array(40)];
    computeFallbackTargetCascades(
      camera,
      light,
      0,
      -1,
      0,
      1,
      fbVps,
      fbPos,
      new Uint32Array(1),
      fbUbos,
      new Float32Array(16),
      new Float32Array(16),
    );
    expect(projectZ(fbVps[0] as Float32Array, 0, 10, 0)).toBeGreaterThan(
      projectZ(fbVps[0] as Float32Array, 0, -10, 0),
    );
  });

  it('computes Reverse-Z [near, far] -> [1, 0] Spot and reflected 6-face Point shadow projections', () => {
    const spotVp = new Float32Array(16);
    computeSpotShadowMatrixReverseZ([0, 5, 0], [0, -1, 0], Math.cos(Math.PI / 4), 0.5, 20, spotVp);
    expect(projectZ(spotVp, 0, 4.5, 0)).toBeCloseTo(1.0, 4); // exact near -> 1.0
    expect(projectZ(spotVp, 0, -15, 0)).toBeCloseTo(0.0, 4); // exact far -> 0.0
    expect(projectZ(spotVp, 0, 3, 0)).toBeGreaterThan(projectZ(spotVp, 0, -5, 0));

    const pointFaces = Array.from({ length: 6 }, () => new Float32Array(16));
    computePointShadowFaceMatricesReverseZ([1, 2, 3], 0.25, 16, pointFaces);
    // Face 0 (+X): point at (1 + 0.25, 2, 3) -> near (1.0), (1 + 16, 2, 3) -> far (0.0).
    expect(projectZ(pointFaces[0] as Float32Array, 1.25, 2, 3)).toBeCloseTo(1.0, 4);
    expect(projectZ(pointFaces[0] as Float32Array, 17, 2, 3)).toBeCloseTo(0.0, 4);
    // Face 5 (-Z): point at (1, 2, 3 - 0.25) -> near (1.0), (1, 2, 3 - 16) -> far (0.0).
    expect(projectZ(pointFaces[5] as Float32Array, 1, 2, 2.75)).toBeCloseTo(1.0, 4);
    expect(projectZ(pointFaces[5] as Float32Array, 1, 2, -13)).toBeCloseTo(0.0, 4);

    // Spot perspective 6-plane culling keeps the near plane active (dropNearPlane = false).
    const planes6 = new Float32Array(24);
    extractFrustumPlanes(spotVp, planes6, false);
    const behindSpot = new ChangedShadowBoundsTracker();
    behindSpot.recordBox(-0.5, 6, -0.5, 0.5, 7, 0.5);
    expect(behindSpot.intersectsFrustum(planes6)).toBe(false);
  });

  it('sets Reverse-Z depthCompare greater-equal on BuiltinResources shadow pipelines', () => {
    const captured: KernelShaderProgramDesc[] = [];
    const assets = {
      registerShaderProgram(desc: KernelShaderProgramDesc) {
        captured.push(desc);
        return ok(captured.length as ShaderProgramId);
      },
      destroyShaderProgram: () => ok(undefined),
    } as unknown as KernelOwnedAssetApi;

    const res = BuiltinResources.create(assets, (b) => b.scene('wgsl', [], 'test-shadow'));
    expect(res.ok).toBe(true);
    expect(captured[0]?.depthStencil?.depthCompare).toBe('greater-equal');
    expect(captured[0]?.depthStencil?.depthWriteEnabled).toBe(true);
  });

  it('resolves typed shadow array shapes and isolates per-layer dirty tracking across CSM, Spot, and lazy Point arrays', () => {
    // 4-BGL + cube-array: up to 8 spots, lazy point cube-array = 0 when pointCount=0, 24 when >=1.
    const noPoint = resolveTypedShadowArrayShapes({
      cascadeCount: 1,
      spotCount: 6,
      pointCount: 0,
      supportsScene4Bgl: true,
      supportsCubeArrayDepth: true,
    });
    expect(noPoint.csmArrayLayers).toBe(2); // max(2, 1)
    expect(noPoint.spotArrayLayers).toBe(6);
    expect(noPoint.pointCubeArrayLayers).toBe(0);

    const withPoint = resolveTypedShadowArrayShapes({
      cascadeCount: 4,
      spotCount: 10,
      pointCount: 2,
      supportsScene4Bgl: true,
      supportsCubeArrayDepth: true,
    });
    expect(withPoint.csmArrayLayers).toBe(4);
    expect(withPoint.activeSpotLayers).toBe(8);
    expect(withPoint.spotArrayLayers).toBe(8);
    expect(withPoint.activePointCubes).toBe(2);
    expect(withPoint.activePointFaces).toBe(12);
    expect(withPoint.pointCubeArrayLayers).toBe(24);

    // WebGL2 compat without cube-array: spot capped at 4, point disabled (0 layers).
    const compat = resolveTypedShadowArrayShapes({
      cascadeCount: 4,
      spotCount: 6,
      pointCount: 2,
      supportsScene4Bgl: false,
      supportsCubeArrayDepth: false,
    });
    expect(compat.activeSpotLayers).toBe(4);
    expect(compat.spotArrayLayers).toBe(4);
    expect(compat.activePointCubes).toBe(0);
    expect(compat.pointCubeArrayLayers).toBe(0);

    // Per-layer dirty tracking: moving a caster inside spot 1 marks ONLY bit 1 dirty.
    const cache = new KernelTypedShadowArrayCache();
    expect(cache.isPointCubeArrayAllocated).toBe(false);
    const spotVps = [new Float32Array(16), new Float32Array(16)];
    computeSpotShadowMatrixReverseZ(
      [-20, 5, 0],
      [0, -1, 0],
      0.8,
      0.5,
      15,
      spotVps[0] as Float32Array,
    );
    computeSpotShadowMatrixReverseZ(
      [20, 5, 0],
      [0, -1, 0],
      0.8,
      0.5,
      15,
      spotVps[1] as Float32Array,
    );
    const masks = new Uint32Array([0xffff_ffff, 0xffff_ffff]);
    const noChanges = new ChangedShadowBoundsTracker();

    const first = cache.spot.evaluate({
      activeLayers: 2,
      allocatedLayers: 2,
      layerDim: 512,
      vps: spotVps,
      layerMasks: masks,
      changes: noChanges,
    });
    expect(first.dirtyLayerMask).toBe(0b11);
    expect(first.reallocated).toBe(true);

    const movedInSpot1 = new ChangedShadowBoundsTracker();
    movedInSpot1.recordBox(19.5, 0, -0.5, 20.5, 2, 0.5);
    const second = cache.spot.evaluate({
      activeLayers: 2,
      allocatedLayers: 2,
      layerDim: 512,
      vps: spotVps,
      layerMasks: masks,
      changes: movedInSpot1,
    });
    expect(second.dirtyLayerMask).toBe(0b10); // ONLY spot layer 1 dirty!
    expect(second.dirtyCount).toBe(1);
    expect(second.reallocated).toBe(false);
  });

  it('packs RectArea half-extents (right*halfW, up*halfH), twoSided bit, and sourceTextureSlot identically in fallback UBO and cluster texture', () => {
    const rectLight = {
      id: 7,
      kind: 'rect' as const,
      position: [1, 2, 3] as const,
      direction: [1, 0, 0] as const, // unit right axis
      range: 2.5, // halfW
      rectHalfHeight: [0, 0.6, 0.8, 1.5] as const, // unit up axis + halfH
      color: [1, 0.8, 0.6] as const,
      intensity: 12,
      twoSided: true,
      sourceTextureSlot: 3,
    } as KernelStandardLightInput;

    const ubo = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    packFallbackSceneUniform(
      ubo,
      {
        width: 128,
        height: 128,
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 0, 5],
        },
        lights: [rectLight],
      },
      undefined,
    );
    const channelsU32 = new Uint32Array(
      ubo.buffer,
      ubo.byteOffset + (136 + MAX_FALLBACK_LIGHTS * 16) * 4,
      MAX_FALLBACK_LIGHTS * 4,
    );
    expect(ubo[136 + 3]).toBe(0);
    expect(ubo[136 + 4]).toBeCloseTo(2.5, 5); // right.x * halfW
    expect(ubo[136 + 5]).toBeCloseTo(0, 5);
    expect(ubo[136 + 6]).toBeCloseTo(0, 5);
    expect(ubo[136 + 11]).toBeCloseTo(1.5, 5); // halfH
    expect(ubo[136 + 12]).toBe(3); // LIGHT_TYPE_RECT
    expect(ubo[136 + 13]).toBeCloseTo(0, 5); // up.x * halfH
    expect(ubo[136 + 14]).toBeCloseTo(0.9, 5); // 0.6 * 1.5
    expect(ubo[136 + 15]).toBeCloseTo(1.2, 5); // 0.8 * 1.5
    expect(channelsU32[2]).toBe(1); // twoSided bit
    expect(channelsU32[3]).toBe(3); // sourceTextureSlot

    const cluster = new KernelClusterLightingBuilder();
    cluster.build(
      [rectLight],
      {
        view: IDENT_MAT4,
        proj: IDENT_MAT4,
        viewProj: IDENT_MAT4,
        position: [0, 0, 5],
        near: 0.1,
        far: 100,
      },
      128,
      128,
    );
    const meta = cluster.packFallbackTexture([rectLight]);
    const bytes = cluster.getFallbackTextureBytes(meta.height);
    const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    for (let w = 0; w < 16; w++) {
      expect(f32[w]).toBeCloseTo(ubo[136 + w] as number, 5);
    }
    expect(u32[18]).toBe(1); // twoSided bit
    expect(u32[19]).toBe(3); // sourceTextureSlot
    expect(KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS).toBe(20);
  });

  it('wires Wave D shadow/LTC/planar ops, compat setSceneShadowMap, capabilities, and BindingSetBuilder helpers', async () => {
    const calls: string[] = [];
    const mockRaw = {
      free: () => {},
      set_capture_resolved: () => {},
      supports_scene_4bgl: () => true,
      supports_cube_array_depth: () => true,
      supports_float16_filterable: () => true,
      supports_r16float_renderable: () => true,
      supports_rg16float_renderable: () => true,
      supports_rgba16float_renderable: () => true,
      supports_rgba32float_renderable: () => false,
      device_limits: () => new Uint32Array([4096, 256, 32, 16, 12, 8, 4, 16, 8, 64]),
      gpu_memory_bytes: () => 0,
      set_scene_shadow_arrays: (csm: number, spot: number, pt: number) =>
        calls.push(`shadow:${csm},${spot},${pt}`),
      set_scene_ltc_textures: (l: number, g: number) => calls.push(`ltc:${l},${g}`),
      set_scene_planar_reflection: (t: number, b: number) => calls.push(`planar:${t},${b}`),
      set_reflection_probes: () => {},
    } as unknown as RawWasmWgpuKernel;
    const mod = {
      kernelWasmMemory: () => new WebAssembly.Memory({ initial: 1 }),
      createWasmWgpuKernelForCanvas: async () => mockRaw,
    };
    const kernel = await WasmWgpuRenderKernel.createForCanvas(mod, null, 'webgpu');

    expect(kernel.supportsCubeArrayDepth()).toBe(true);
    expect(kernel.float16Filterable()).toBe(true);
    expect(kernel.r16floatRenderable()).toBe(true);
    expect(kernel.rg16floatRenderable()).toBe(true);
    expect(kernel.rgba16floatRenderable()).toBe(true);
    expect(kernel.rgba32floatRenderable()).toBe(false);
    expect(kernel.maxColorAttachments()).toBe(8);
    expect(kernel.maxColorAttachmentBytesPerSample()).toBe(64);
    expect(kernel.deviceLimits()?.maxColorAttachments).toBe(8);
    expect(kernel.deviceLimits()?.maxColorAttachmentBytesPerSample).toBe(64);

    kernel.assets.setSceneShadowArrays?.(11 as TextureId, 12 as TextureId, 13 as TextureId);
    // Dedup skips identical call.
    kernel.setSceneShadowArrays(11 as TextureId, 12 as TextureId, 13 as TextureId);
    // Backward-compat setSceneShadowMap forwards to setSceneShadowArrays(id, 0, 0).
    kernel.assets.setSceneShadowMap?.(21 as TextureId);
    kernel.assets.setSceneLtcTextures?.(31 as TextureId, 32 as TextureId);
    expect(kernel.hasSceneReflectionBindings).toBe(false);
    kernel.assets.setScenePlanarReflection?.(41 as TextureId, 42 as BufferId);

    expect(calls).toEqual(['shadow:11,12,13', 'shadow:21,0,0', 'ltc:31,32', 'planar:41,42']);
    expect(kernel.hasSceneReflectionBindings).toBe(true);
    kernel.assets.setReflectionProbes?.({ pmremArray: 51 as TextureId, table: 52 as BufferId });
    kernel.assets.setScenePlanarReflection?.(0, 0);
    expect(kernel.hasSceneReflectionBindings).toBe(true);
    kernel.assets.setReflectionProbes?.(undefined);
    expect(kernel.hasSceneReflectionBindings).toBe(false);

    const rec = new FrameRecorder();
    rec.reset(1, 64, 64);
    const setId = rec
      .beginBindingSet()
      .bindSceneShadowArrays(11 as TextureId, 12 as TextureId, 13 as TextureId)
      .bindScenePlanarReflection(41 as TextureId)
      .finish();
    expect(setId).toBeGreaterThan(0);
    expect(SCENE_EXTRA_SLOT_SHADOW_CSM).toBe(0);
    expect(SCENE_EXTRA_SLOT_SHADOW_SPOT).toBe(6);
    expect(SCENE_EXTRA_SLOT_SHADOW_POINT).toBe(7);
    expect(SCENE_EXTRA_SLOT_PLANAR_REFLECTION).toBe(8);
  });
});
