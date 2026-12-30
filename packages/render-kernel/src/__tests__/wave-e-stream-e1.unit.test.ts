import { canUseStandardVsmRasterForCustomShadow } from '@forgeax/engine-shader/feature-vsm';
import { packStandardViewTailUniforms } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { reinterleaveStandardMeshStreams } from '../desktop/core.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import {
  applyKernelPreViewTranslation,
  buildCompactVsOutStructWgsl,
  buildTier1CustomMaterialLayout,
  computeCompactVsOutVaryingCount,
  computePreViewTranslationF64,
  createDefaultMaterialSamplerDesc,
  DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY,
  decodeTangentFrame32Word,
  encodeTangentFrame32Word,
  extractPsoKeyVertexLayoutId,
  getCachedBufferI32View,
  getCachedBufferU32View,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_VIEW_FLAG_IS_ORTHO,
  KernelStableViewOrigin,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
  packDepthPositionStream12B,
  packFiveStreamSkinned36B,
  packFiveStreamStatic24B,
  packMaskedDepthStream20B,
  packPsoKeyInto,
  packSkinnedDepthStream24B,
  packTier1UvTransformSlot,
  resolveStandardMaterialTextureTier,
  StandardMaterialTextureSlot,
  shiftKernelUpsertsByTranslation,
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
  VertexLayoutProjectionTable,
  VIEW_UNIFORM_BYTES,
  VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET,
  VIEW_UNIFORM_SLOT_STRIDE,
  VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET,
  VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET,
  VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET,
} from '../index.js';
import { KernelViewUniform } from '../pipeline/shared-shaders.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import {
  StandardRendererPasses,
  type StandardRendererPassHost,
} from '../pipeline/standard-renderer-passes.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';

describe('Wave E Step 0 & Stream E1 contracts', () => {
  it('verifies Contract A 26+4 texture slots, standardReusesOcclusionFromMR, Tier-0/Tier-1 resolution, and 48B UV tail', () => {
    expect(StandardMaterialTextureSlot.baseColor).toBe(0);
    expect(StandardMaterialTextureSlot.scatterMask).toBe(25);
    expect(StandardMaterialTextureSlot.directDfgLut).toBe(29);
    expect(createDefaultMaterialSamplerDesc().maxAnisotropy).toBe(
      DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY,
    );

    const tier0 = resolveStandardMaterialTextureTier(0b1_0101, true);
    expect(tier0.tier).toBe('tier0');
    expect(tier0.reusesOcclusionFromMetallicRoughness).toBe(true);
    expect(tier0.activeMaterialSlots).toEqual([0, 2]);
    expect(tier0.uvTransformTailBytes).toBe(0);

    const tier1Mask =
      (1 << StandardMaterialTextureSlot.baseColor) |
      (1 << StandardMaterialTextureSlot.clearcoat) |
      (1 << StandardMaterialTextureSlot.transmission);
    const tier1 = resolveStandardMaterialTextureTier(tier1Mask, false);
    expect(tier1.tier).toBe('tier1');
    expect(tier1.activeMaterialSlots).toEqual([
      StandardMaterialTextureSlot.baseColor,
      StandardMaterialTextureSlot.clearcoat,
      StandardMaterialTextureSlot.transmission,
    ]);
    expect(tier1.uvTransformTailBytes).toBe(3 * 48);

    const customBgl = buildTier1CustomMaterialLayout(tier1.activeMaterialSlots, 16, 4);
    expect(customBgl.length).toBe(6);
    expect(customBgl[0]).toEqual({ binding: 1, visibility: 'fragment', kind: 'texture-2d' });
    expect(customBgl[1]).toEqual({ binding: 2, visibility: 'fragment', kind: 'sampler-filtering' });

    const uvBuf = new Float32Array(12);
    packTier1UvTransformSlot(uvBuf, 0, [2, 0, 0, 3], [0.25, 0.5], [0.1, -0.2], 2, true);
    expect(uvBuf[0]).toBe(2);
    expect(uvBuf[3]).toBe(3);
    expect(uvBuf[4]).toBe(0.25);
    expect(uvBuf[8]).toBe(2);
    expect(uvBuf[9]).toBe(1);
  });

  it('verifies Contract B ViewUniform 2048B tail, zero-GC u32/i32 caching, 6 clip planes, f64 TranslatedWorld, and infinite Reverse-Z far=0', () => {
    expect(VIEW_UNIFORM_BYTES).toBe(2048);
    expect(VIEW_UNIFORM_SLOT_STRIDE).toBe(2048);
    const vu = new KernelViewUniform(VIEW_UNIFORM_BYTES);
    expect(vu.bytes.byteLength).toBe(2048);
    expect(vu.u32.buffer).toBe(vu.f32.buffer);
    expect(getCachedBufferU32View(vu.f32)).toBe(getCachedBufferU32View(vu.f32));
    expect(getCachedBufferI32View(vu.f32)).toBe(getCachedBufferI32View(vu.f32));

    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const orthoProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -0.01, 0, 0, 0, 1, 1]);
    vu.begin({ viewProj: identity, position: [100_000_000.25, -50_000.5, 12.75], exposure: 1 });
    packStandardViewTailUniforms(
      vu.f32,
      {
        width: 1280,
        height: 720,
        lights: [],
        compactGbuffer: true,
        camera: {
          viewProj: identity,
          proj: orthoProj,
          projection: 'orthographic',
          position: [100_000_000.25, -50_000.5, 12.75],
          near: 0.25,
          far: Number.POSITIVE_INFINITY,
          surfaceMipBias: -0.5,
          sunSourceRadius: 0.0093,
          preViewTranslation: computePreViewTranslationF64([100_000_000.25, -50_000.5, 12.75]),
          clippingPlanes: [
            [1, 0, 0, -1],
            [0, 1, 0, -2],
            [0, 0, 1, -3],
            [-1, 0, 0, -4],
            [0, -1, 0, -5],
            [0, 0, -1, -6],
          ],
        },
      },
      undefined,
      0.02,
      undefined,
      false,
      false,
      undefined,
      undefined,
      1,
      1,
      true,
      7,
    );

    // Infinite far packs 0.0 into ssr_proj_meta.y (offset 452 + 21 = 473) with zero Infinity/NaN!
    expect(vu.f32[472]).toBeCloseTo(0.25, 6);
    expect(vu.f32[473]).toBe(0);
    expect(Number.isFinite(vu.f32[473])).toBe(true);
    // Backward-compatible clip_meta.w === 1.0 AND view_flags.x has KERNEL_VIEW_FLAG_IS_ORTHO
    expect(vu.f32[179]).toBe(1);
    const u32 = getCachedBufferU32View(vu.f32);
    expect((Number(u32[180]) & KERNEL_VIEW_FLAG_IS_ORTHO) !== 0).toBe(true);
    // 6 active clip planes -> count=6, mask=0x3f in view_flags.w (u32[183])
    expect(u32[183]).toBe(6 | (0x3f << 8));
    expect(vu.f32[VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET + 3]).toBe(-3);
    expect(vu.f32[VIEW_UNIFORM_CLIP_PLANES_EXT_FLOAT_OFFSET + 15]).toBe(-6);
    expect(vu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET]).toBeCloseTo(-0.5, 6);
    expect(vu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 1]).toBe(0);
    expect(vu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 2]).toBe(0);
    expect(vu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 3]).toBe(0);
    expect(vu.f32[VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET + 3]).toBeCloseTo(0.0093, 6);
    expect(u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 1]).toBe(1);
    expect(u32[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 2]).toBe(1);
    expect(KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL).toContain('fn kernel_reverse_z_linear_depth(');

    // Specified-equirect tint encodes (tint - 1) into surface_mip_bias.yzw; physical-atmosphere writes 0.
    const tintVu = new KernelViewUniform(VIEW_UNIFORM_BYTES);
    packStandardViewTailUniforms(
      tintVu.f32,
      {
        width: 1280,
        height: 720,
        lights: [],
        envCubeSource: 'specified-equirect',
        envCubeTint: [1.25, 0.8, 0.5],
        camera: {
          viewProj: new Float32Array(16),
          position: [0, 0, 0],
        },
      },
      undefined,
      0.02,
      undefined,
      false,
      false,
    );
    expect(tintVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 1]).toBeCloseTo(0.25, 6);
    expect(tintVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 2]).toBeCloseTo(-0.2, 6);
    expect(tintVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 3]).toBeCloseTo(-0.5, 6);

    const atmoVu = new KernelViewUniform(VIEW_UNIFORM_BYTES);
    packStandardViewTailUniforms(
      atmoVu.f32,
      {
        width: 1280,
        height: 720,
        lights: [],
        envCubeSource: 'physical-atmosphere',
        envCubeTint: [1.25, 0.8, 0.5],
        camera: {
          viewProj: new Float32Array(16),
          position: [0, 0, 0],
        },
      },
      undefined,
      0.02,
      undefined,
      false,
      false,
    );
    expect(atmoVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 1]).toBe(0);
    expect(atmoVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 2]).toBe(0);
    expect(atmoVu.f32[VIEW_UNIFORM_SURFACE_MIP_BIAS_VEC_FLOAT_OFFSET + 3]).toBe(0);
  });

  it('bounds the residual on grid and radius crossings without dropping rotated view motion', () => {
    const origin = new KernelStableViewOrigin();
    const proj = kernelMat4Perspective(1, 2, 0.08, 120000, new Float32Array(16));
    const sample = (x: number, y = 0, z = 0) => {
      const position = [x, y, z] as const;
      const view = kernelMat4LookAt(
        position,
        [x - 3, y + 1, z - 4],
        [0, 1, 0],
        new Float32Array(16),
      );
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      return applyKernelPreViewTranslation(
        { viewHistoryKey: 'eye', view, proj, viewProj, position, clippingPlane: [1, 0, 0, -x] },
        [{ id: 1, kind: 'point', position: [x + 1, y - 2, z + 3], color: [1, 1, 1], intensity: 1 }],
        origin,
      );
    };
    expect(sample(16384).camera.preViewTranslation).toBeUndefined();
    const initial = sample(16384.125).camera;
    for (const x of [16383.875, 16415.875, 16416.125, 16415.875, 16640]) {
      const { camera } = sample(x);
      expect(camera.preViewTranslation).toEqual([-16384, 0, 0]);
      expect(camera.historyVersion).toBe(initial.historyVersion);
    }
    expect(sample(16640.125).camera.historyVersion).not.toBe(initial.historyVersion);
    expect(sample(16320).camera.preViewTranslation).toBeUndefined();
    const { camera, lights } = sample(-18713.5, 93, 37);
    const [x, y, z] = camera.position;
    expect(camera.position).toEqual([-25.5, 29, -27]);
    expect(lights[0]?.position).toEqual([x + 1, y - 2, z + 3]);
    expect(camera.clippingPlane?.[3]).toBe(-x);
    const view = camera.view;
    if (!view) throw new Error('missing residual view');
    const ref = kernelMat4LookAt([x, y, z], [x - 3, y + 1, z - 4], [0, 1, 0], new Float32Array(16));
    const vp = kernelMat4Multiply(proj, ref, new Float32Array(16));
    for (let i = 0; i < 16; i++) {
      expect(view[i]).toBeCloseTo(Number(ref[i]), 4);
      expect(camera.viewProj[i]).toBeCloseTo(Number(vp[i]), 4);
    }
  });

  it.each([
    false,
    true,
  ])('keeps absolute surface and reused CSM origins aligned (stable=%s)', (stable) => {
    const originState = stable ? new KernelStableViewOrigin() : undefined;
    const mockSlots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(mockSlots, [csmShadowPlugin]);
    const passes = new StandardRendererPasses({
      assets: { createTexture: () => ok(1), createDynamicTexture: () => ok(1) },
      supportsScene4Bgl: true,
      shadowMapSize: 512,
      hdrFormat: 'rgba16float',
      slots: mockSlots,
    } as unknown as StandardRendererPassHost);
    const sun = {
      id: 1,
      kind: 'directional',
      color: [1, 1, 1],
      intensity: 1,
      castShadow: true,
      cascadeCount: 3,
    } as const;
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const { cascadeViewUboBytes } = passes as unknown as {
      readonly cascadeViewUboBytes: readonly Uint8Array[];
    };
    const anchor = [7200.5, 18, -17120.25];
    const model = identity.slice();
    model.set(anchor, 12);
    const vu = new KernelViewUniform(VIEW_UNIFORM_BYTES);
    for (const position of [
      [0, 0, -16384],
      [0, 0, -16384.125],
      [7200, 18, -17120],
      [12, 3, 4],
    ] as const) {
      const { camera } = applyKernelPreViewTranslation(
        { position, view: identity, proj: identity, viewProj: identity, viewHistoryKey: 'main' },
        [],
        originState,
      );
      const row = { entityId: 1, meshKey: 2, materialKey: 3, worldMatrix: model };
      if (camera.preViewTranslation)
        shiftKernelUpsertsByTranslation([row], camera.preViewTranslation);
      vu.begin(camera);
      packStandardViewTailUniforms(
        vu.f32,
        { width: 64, height: 64, camera, lights: [sun] },
        undefined,
        0,
        undefined,
        false,
      );
      const enabled = getCachedBufferU32View(vu.f32)[
        VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 2
      ];
      expect(enabled).toBe(Number(Math.hypot(...position) > 16384));
      const offset = VIEW_UNIFORM_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET;
      const translation = enabled ? Array.from(vu.f32.subarray(offset, offset + 3)) : [0, 0, 0];
      const eye = Array.from(vu.f32.subarray(100, 103));
      expect(eye.map((v, i) => v - Number(translation[i]))).toEqual(position);
      vu.fog(
        { mode: 'exp', color: [1, 1, 1], density: 0.01, heightFalloff: 0.002 },
        camera.preViewTranslation,
      );
      expect(Number(vu.f32[124]) * Math.exp(-0.002 * Number(eye[1]))).toBeCloseTo(
        0.01 * Math.exp(-0.002 * position[1]),
        8,
      );
      const ws = Array.from(row.worldMatrix.subarray(12, 15));
      expect(ws.map((v, i) => v - Number(translation[i]))).toEqual(anchor);
      expect(passes.prepareShadowAtlas(camera, [sun])?.cascadeCount).toBe(3);
      for (const bytes of cascadeViewUboBytes.slice(0, 3)) {
        const origin = new Float32Array(bytes.buffer, bytes.byteOffset + 208, 4);
        expect(Array.from(origin)).toEqual([...translation, 0]);
      }
    }
  });

  it('verifies Contract C/D VertexLayoutProjectionTable 1..255, tangentFrame32 precision, compact VsOut <= 14, and desktop/core.ts 24B/36B 5-Stream parity', () => {
    const table = new VertexLayoutProjectionTable();
    expect(table.size).toBe(10);
    expect(
      table.projectOrRegister(
        'uniform-single-weight-52:52:0@0:float32x3,1@12:float32x3,2@24:float32x2,3@32:float32x4,4@48:uint8x4',
      ),
    ).toBe(10);
    const keyOut = new Uint32Array(4);
    for (let id = 11; id <= 255; id++) {
      const assigned = table.projectOrRegister(`dyn-layout-${id}`);
      expect(assigned).toBe(id);
      packPsoKeyInto(keyOut, 0, 123, Number(assigned), 1, 0, 2, 0, 0);
      expect(extractPsoKeyVertexLayoutId(Number(keyOut[0]))).toBe(id);
    }
    expect(table.projectOrRegister('overflow')).toBeUndefined();

    // tangentFrame32 roundtrip across arbitrary frames & handedness +/-1
    const frames: readonly [number, number, number, number, number, number, 1 | -1][] = [
      [0, 0, 1, 1, 0, 0, 1],
      [0, 0, -1, 0, 1, 0, -1],
      [0.57735, -0.57735, 0.57735, Math.SQRT1_2, Math.SQRT1_2, 0, -1],
      [-0.267261, 0.534522, -0.801784, 0.894427, 0.447214, 0, 1],
    ];
    const dec = new Float32Array(7);
    for (const [nx, ny, nz, tx, ty, tz, h] of frames) {
      const word = encodeTangentFrame32Word(nx, ny, nz, tx, ty, tz, h);
      decodeTangentFrame32Word(word, dec, 0);
      expect(Number(dec[0]) * nx + Number(dec[1]) * ny + Number(dec[2]) * nz).toBeGreaterThan(
        0.999,
      );
      expect(Number(dec[3]) * tx + Number(dec[4]) * ty + Number(dec[5]) * tz).toBeGreaterThan(
        0.998,
      );
      expect(dec[6]).toBe(h);
    }

    // 5-Stream 24B static -> desktop/core.ts reinterleaveStandardMeshStreams 48B parity
    const static48 = new Float32Array([
      -1,
      -1,
      0,
      0,
      0,
      1,
      0,
      0,
      1,
      0,
      0,
      -1,
      1,
      -1,
      0,
      0,
      1,
      0,
      1,
      0,
      0,
      0,
      1,
      1,
      0,
      1,
      0,
      -0.57735,
      0.57735,
      0.57735,
      0.5,
      1,
      Math.SQRT1_2,
      Math.SQRT1_2,
      0,
      -1,
    ]);
    const packed24 = packFiveStreamStatic24B(static48, 3);
    expect(packed24.bytes.byteLength).toBe(3 * 24);
    expect(packed24.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_STATIC_PACKED_24);

    const desktopStatic = reinterleaveStandardMeshStreams(
      {
        vertexLayoutId: packed24.vertexLayoutId,
        vertexCount: 3,
        indexCount: 3,
        vertexStreams: packed24.streams,
      },
      packed24.bytes,
    );
    expect(desktopStatic.cleanDesc.vertexStreams).toBeUndefined();
    expect(desktopStatic.cleanDesc.vertexLayoutId).toBe(1);
    const restored48 = new Float32Array(desktopStatic.interleavedBytes.buffer);
    expect(restored48.length).toBe(36);
    for (let v = 0; v < 3; v++) {
      const b = v * 12;
      expect(restored48[b]).toBeCloseTo(static48[b] ?? 0, 6);
      expect(restored48[b + 1]).toBeCloseTo(static48[b + 1] ?? 0, 6);
      expect(restored48[b + 2]).toBeCloseTo(static48[b + 2] ?? 0, 6);
      const nDot =
        Number(restored48[b + 3]) * Number(static48[b + 3]) +
        Number(restored48[b + 4]) * Number(static48[b + 4]) +
        Number(restored48[b + 5]) * Number(static48[b + 5]);
      const tDot =
        Number(restored48[b + 8]) * Number(static48[b + 8]) +
        Number(restored48[b + 9]) * Number(static48[b + 9]) +
        Number(restored48[b + 10]) * Number(static48[b + 10]);
      expect(nDot).toBeGreaterThan(0.999);
      expect(tDot).toBeGreaterThan(0.998);
      expect(restored48[b + 11]).toBe(static48[b + 11]);
    }

    // 5-Stream 40B static with color + 12B/20B/24B depth streams + 36B skinned -> desktop 80B parity
    const colors = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 0.5]);
    const packed40 = packFiveStreamStatic24B(static48, 3, colors);
    expect(packed40.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40);
    expect(packDepthPositionStream12B(new Float32Array(9), 3).bytes.byteLength).toBe(36);
    expect(
      packMaskedDepthStream20B(new Float32Array(9), new Float32Array(6), 3).bytes.byteLength,
    ).toBe(60);

    const skinned80 = new Float32Array(2 * 20);
    skinned80.set([1, 2, 3, 0, 0, 1, 0.25, 0.75, 1, 0, 0, -1, 3, 12, 0, 0, 0.6, 0.4, 0, 0], 0);
    skinned80.set([4, 5, 6, 0, 1, 0, 0.5, 0.5, 0, 0, 1, 1, 7, 1, 0, 0, 1, 0, 0, 0], 20);
    expect(packSkinnedDepthStream24B(skinned80, 2).bytes.byteLength).toBe(48);
    const packed36 = packFiveStreamSkinned36B(skinned80, 2);
    expect(packed36.bytes.byteLength).toBe(72);
    expect(packed36.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_SKINNED_PACKED_36);
    const desktopSkinned = reinterleaveStandardMeshStreams(
      {
        vertexLayoutId: packed36.vertexLayoutId,
        vertexCount: 2,
        indexCount: 0,
        vertexStreams: packed36.streams,
      },
      packed36.bytes,
    );
    expect(desktopSkinned.cleanDesc.vertexLayoutId).toBe(2);
    const restored80 = new Float32Array(desktopSkinned.interleavedBytes.buffer);
    expect(restored80[12]).toBe(3);
    expect(restored80[13]).toBe(12);
    expect(restored80[16]).toBeCloseTo(0.6, 2);
    expect(restored80[17]).toBeCloseTo(0.4, 2);
    expect(restored80[11]).toBe(-1);

    // Compact VsOut invariant & WebGL2 <= 14 cap
    expect(computeCompactVsOutVaryingCount()).toBe(3);
    const vsOutWgsl = buildCompactVsOutStructWgsl({
      includeTangent: true,
      includeVertexColor: true,
      extraUvPairs: 2,
      includeVelocityClipDelta: true,
    });
    expect(vsOutWgsl).toContain('@builtin(position) @invariant clip: vec4<f32>,');
    expect(vsOutWgsl).toContain('world_t: vec4<f32>,');
    expect(vsOutWgsl).not.toContain('world_b');
  });
});

it('packs active typed cascade scales from the current VP without changing legacy atlas cells', () => {
  const view = new KernelViewUniform();
  const vp = new Float32Array([3, 0, 0, 0, 4, 0, 0, 0, 0, 7, 2, 0, 12, 30, 90, 1]);
  view.cascade(0, vp);
  view.atlasGrid(2, 2, 1 / 2048, 1 / 2048, 1);
  expect([...view.f32.subarray(84, 92)]).toEqual([5, 7, 2, -0.5, 0.5, 0, 0.5, 0.5]);
  view.atlasGrid(2, 2, 1 / 2048, 1 / 2048);
  expect([...view.f32.subarray(84, 88)]).toEqual([0, 0, 0.5, 0.5]);
});

it('keeps Wave E standard-shadow marking private and clears marker on same-key replace or reload', () => {
  expect('markSynthesizedStandardShadow' in KernelStandardSceneRenderer.prototype).toBe(false);

  let nextProg = 1;
  const customShaders = new Map<
    string,
    {
      source?: string;
      code: string;
      passVariant?: boolean;
      options: { customMaterialLayout?: readonly unknown[]; lazy?: boolean };
      skinned: boolean;
      compiledShaderId?: number;
      resolutionState: string;
      synthesizedStandardShadow?: boolean;
    }
  >();
  const fakeRenderer = Object.create(KernelStandardSceneRenderer.prototype) as {
    customShaders: typeof customShaders;
    materials: Map<unknown, unknown>;
    resources: { linkSceneProgram(src: string): { code: string; passVariant: boolean } };
    assets: { destroyShaderProgram(id: number): void };
    compileCustomShader(key: string, code: string): { ok: true; value: number };
    registerCustomShader: KernelStandardSceneRenderer['registerCustomShader'];
    reloadCustomShader: KernelStandardSceneRenderer['reloadCustomShader'];
  };
  fakeRenderer.customShaders = customShaders;
  fakeRenderer.materials = new Map();
  fakeRenderer.resources = {
    linkSceneProgram: (src: string) => ({ code: src, passVariant: false }),
  };
  fakeRenderer.assets = { destroyShaderProgram() {} };
  fakeRenderer.compileCustomShader = () => ok(nextProg++);

  const customLayout = buildTier1CustomMaterialLayout([StandardMaterialTextureSlot.Albedo]);

  // Unmarked user record sharing Wave E key prefix is rejected.
  fakeRenderer.registerCustomShader('__wave_e_shd_user', 'fn vs_main() {}', {
    customMaterialLayout: customLayout,
  });
  expect(
    canUseStandardVsmRasterForCustomShadow(
      { key: 'm-user', customShadowShaderKey: '__wave_e_shd_user' },
      customShaders.get('__wave_e_shd_user') as never,
    ),
  ).toBe(false);

  // Even if a record was previously marked synthesized, same-key replacement or reload clears the marker.
  const rec = customShaders.get('__wave_e_shd_user');
  if (rec) rec.synthesizedStandardShadow = true;
  expect(
    canUseStandardVsmRasterForCustomShadow(
      { key: 'm-user', customShadowShaderKey: '__wave_e_shd_user' },
      customShaders.get('__wave_e_shd_user') as never,
    ),
  ).toBe(true);

  fakeRenderer.registerCustomShader('__wave_e_shd_user', 'fn vs_main_v2() {}', {
    customMaterialLayout: customLayout,
  });
  expect(customShaders.get('__wave_e_shd_user')?.synthesizedStandardShadow).toBeUndefined();
  expect(
    canUseStandardVsmRasterForCustomShadow(
      { key: 'm-user', customShadowShaderKey: '__wave_e_shd_user' },
      customShaders.get('__wave_e_shd_user') as never,
    ),
  ).toBe(false);

  const rec2 = customShaders.get('__wave_e_shd_user');
  if (rec2) rec2.synthesizedStandardShadow = true;
  fakeRenderer.reloadCustomShader('__wave_e_shd_user', 'fn vs_main_v3() {}', {
    customMaterialLayout: customLayout,
  });
  expect(customShaders.get('__wave_e_shd_user')?.synthesizedStandardShadow).toBeUndefined();
  expect(
    canUseStandardVsmRasterForCustomShadow(
      { key: 'm-user', customShadowShaderKey: '__wave_e_shd_user' },
      customShaders.get('__wave_e_shd_user') as never,
    ),
  ).toBe(false);
});
