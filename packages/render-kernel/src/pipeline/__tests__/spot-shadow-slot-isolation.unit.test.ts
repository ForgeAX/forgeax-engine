import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packSpotShadowUniforms,
  packStandardViewTailUniforms,
  SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET,
  SPOT_SHADOW_LIGHTS_FLOAT_OFFSET,
  SPOT_SHADOW_VP_FLOAT_OFFSET,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../../command-stream.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../../contract.js';
import { ok } from '../../errors.js';
import { mountRenderPluginsSync } from '../../graph/render-plugin-host.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { csmShadowPlugin } from '../../plugins/csm-shadow.js';
import { VIEW_UNIFORM_BYTES, VIEW_UNIFORM_SLOT_STRIDE } from '../../pso-key.js';
import { SceneDeltaWriter } from '../../scene-delta.js';
import { WGSL_KERNEL_4BGL_PBR, WGSL_KERNEL_4BGL_PBR_SKINNED } from '../shaders.js';
import { KERNEL_STANDARD_VIEW_UNIFORM, KernelViewUniform } from '../shared-shaders.js';
import { KernelStandardSceneRenderer } from '../standard-renderer.js';
import {
  computeShadowAtlasLayout,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
} from '../standard-renderer-resources.js';

function createCamera(): KernelStandardCameraInput {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([0, 6, 14], [0, 1, 0], [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 120, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    viewProj,
    view,
    proj,
    position: [0, 6, 14],
    near: 0.1,
    far: 120,
    fov: Math.PI / 3,
    aspect: 16 / 9,
  };
}

function createMock4BglKernel(): {
  readonly kernel: RenderKernelExecutionTarget;
  readonly getLastViewUniformBytes: () => Uint8Array | undefined;
} {
  let nextId = 1;
  let lastViewUniformBytes: Uint8Array | undefined;

  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as MeshId),
    destroyMesh: () => {},
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => {},
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => {},
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => {},
    createMaterial: () => ok(nextId++ as MaterialId),
    destroyMaterial: () => {},
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    createDynamicTexture: () => ok(nextId++ as DynamicTextureId),
    uploadDynamicTexture: () => ok(true),
    destroyDynamicTexture: () => {},
  };

  let nextCull = 1;
  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'rust-wasm-rhi',
    supportsScene4Bgl: true,
    assets,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    cull: () => ok({ cullId: nextCull++ as CullId, visibleCount: 0 }),
    beginFrame: (frameId, width, height) => ok(new FrameRecorder(frameId, width, height)),
    submitFrame: (rec) => {
      const uniform = rec.uniformDataSlice;
      if (uniform.byteLength >= VIEW_UNIFORM_SLOT_STRIDE) {
        lastViewUniformBytes = uniform.slice(0, VIEW_UNIFORM_SLOT_STRIDE);
      }
      return ok({
        frameId: rec.frameId,
        sceneRevision: 1,
        commandCount: 0,
        drawCount: 0,
        passCount: 0,
        transientTexturesReused: 0,
        transientTexturesCreated: 0,
      });
    },
    dispose: () => {},
  };

  return { kernel, getLastViewUniformBytes: () => lastViewUniformBytes };
}

function makeSpotLight(
  id: number,
  x: number,
  castShadow: boolean,
  shadowIntensity = 1.0,
): KernelStandardLightInput {
  return {
    id,
    kind: 'spot',
    position: [x, 4, 2],
    direction: [0, -0.8, -0.6],
    color: [1, 0.9, 0.8],
    intensity: 150,
    range: 10,
    outerConeCos: Math.cos((35 * Math.PI) / 180),
    innerConeCos: Math.cos((20 * Math.PI) / 180),
    decay: 2,
    castShadow,
    shadowIntensity,
  };
}

describe('SpotLight shadow slot isolation (RC-E1)', () => {
  it('expands MAX_SHADOW_SLOTS to 36 and lays out atlases cleanly up to 36 slots within 4096px', () => {
    expect(MAX_SPOT_SHADOW_SLOTS).toBe(8);
    expect(MAX_SHADOW_SLOTS).toBe(36);
    expect(VIEW_UNIFORM_BYTES).toBe(2048);
    expect(VIEW_UNIFORM_SLOT_STRIDE).toBe(2048);
    expect(VIEW_UNIFORM_SLOT_STRIDE % 256).toBe(0);
    expect(VIEW_UNIFORM_SLOT_STRIDE).toBeGreaterThanOrEqual(
      (SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + MAX_SPOT_SHADOW_SLOTS * 4) * 4,
    );

    // Non-point layouts preserve 1..4 full-res behavior and cleanly handle 5..12 spot/CSM slots.
    expect(computeShadowAtlasLayout(2, false, 2048)).toEqual({
      cols: 2,
      rows: 1,
      tileDim: 2048,
      width: 4096,
      height: 2048,
    });
    const noPoint8 = computeShadowAtlasLayout(8, false, 2048);
    expect(noPoint8).toEqual({
      cols: 4,
      rows: 2,
      tileDim: 1024,
      width: 4096,
      height: 2048,
    });
    const noPoint12 = computeShadowAtlasLayout(12, false, 2048);
    expect(noPoint12).toEqual({
      cols: 4,
      rows: 3,
      tileDim: 1024,
      width: 4096,
      height: 3072,
    });

    // Point-shadow / dense layouts cover 1..36 slots with tileDim <= 512 and atlas <= 4096.
    for (const total of [6, 8, 12, 16, 20, 24, 25, 30, 36]) {
      const layout = computeShadowAtlasLayout(total, true, 1024);
      expect(layout.cols * layout.rows).toBeGreaterThanOrEqual(total);
      expect(layout.tileDim).toBeLessThanOrEqual(512);
      expect(layout.width).toBeLessThanOrEqual(4096);
      expect(layout.height).toBeLessThanOrEqual(4096);
    }
    expect(computeShadowAtlasLayout(20, true, 1024)).toEqual({
      cols: 5,
      rows: 4,
      tileDim: 512,
      width: 2560,
      height: 2048,
    });
    expect(computeShadowAtlasLayout(36, true, 1024)).toEqual({
      cols: 6,
      rows: 6,
      tileDim: 512,
      width: 3072,
      height: 3072,
    });
  });

  it('allocates non-overlapping slots for 3 CSM + 5 Spot + 2 Point (20 slots) and packs exact ViewUniform fields', () => {
    const { kernel, getLastViewUniformBytes } = createMock4BglKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      shadowMapSize: 1024,
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [csmShadowPlugin]);
    try {
      const camera = createCamera();
      const lights: KernelStandardLightInput[] = [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.3, -1, -0.2],
          color: [0.6, 0.7, 1.0],
          intensity: 0.85,
          castShadow: true,
          cascadeCount: 3,
          shadowIntensity: 0.9,
        },
        makeSpotLight(2, -5, true, 1.0), // L_A1 -> lightIndex 1, localSlot 0, atlasSlot 3
        makeSpotLight(3, 0, true, 1.0), // L_A2 -> lightIndex 2, localSlot 1, atlasSlot 4
        makeSpotLight(4, 5, true, 1.0), // L_A3 -> lightIndex 3, localSlot 2, atlasSlot 5
        makeSpotLight(5, -2, false, 1.0), // unshadowed spot -> lightIndex 4, extra.w = 0
        makeSpotLight(6, 8, true, 1.0), // L_C2 -> lightIndex 5, localSlot 3, atlasSlot 6
        {
          id: 7,
          kind: 'point',
          position: [-8.5, 2.15, 6.25],
          color: [1, 0.4, 0.2],
          intensity: 64,
          range: 5.4,
          castShadow: true,
          shadowNear: 0.3,
          shadowDistance: 5.5,
          shadowIntensity: 1.0,
        }, // L_B1 -> baseSlot 8 (8..13)
        makeSpotLight(8, 4.75, true, 1.0), // L_E7 -> lightIndex 7, localSlot 4, atlasSlot 7
        {
          id: 9,
          kind: 'point',
          position: [8.7, 2.45, 7.65],
          color: [0.3, 0.9, 1.0],
          intensity: 6.5,
          range: 5.0,
          castShadow: true,
          shadowNear: 0.22,
          shadowDistance: 5.5,
          shadowIntensity: 1.0,
        }, // L_C3 -> baseSlot 14 (14..19)
      ];

      const atlas = renderer.prepareShadowAtlas(camera, lights);
      expect(atlas).toBeDefined();
      expect(atlas?.cascadeCount).toBe(20);
      expect(atlas?.atlasCols).toBe(5);
      expect(atlas?.atlasRows).toBe(4);
      expect(atlas?.atlasWidth).toBe(2560);
      expect(atlas?.atlasHeight).toBe(2048);

      // Verify exact SpotLight slot allocation (5 spots -> localSlot 0..4, atlasSlot 3..7).
      expect(atlas?.spotShadows).toEqual([
        { lightIndex: 1, localSlot: 0, atlasSlot: 3 },
        { lightIndex: 2, localSlot: 1, atlasSlot: 4 },
        { lightIndex: 3, localSlot: 2, atlasSlot: 5 },
        { lightIndex: 5, localSlot: 3, atlasSlot: 6 },
        { lightIndex: 7, localSlot: 4, atlasSlot: 7 },
      ]);

      // Verify PointLights follow spot shadows without any overlap.
      expect(
        atlas?.pointShadows?.map((p) => ({ lightIndex: p.lightIndex, baseSlot: p.baseSlot })),
      ).toEqual([
        { lightIndex: 6, baseSlot: 8 },
        { lightIndex: 8, baseSlot: 14 },
      ]);

      // Verify all 20 occupied slots are strictly unique.
      const usedSlots = new Set<number>([0, 1, 2]);
      for (const ss of atlas?.spotShadows ?? []) {
        expect(usedSlots.has(ss.atlasSlot)).toBe(false);
        usedSlots.add(ss.atlasSlot);
      }
      for (const ps of atlas?.pointShadows ?? []) {
        for (let f = 0; f < 6; f++) {
          expect(usedSlots.has(ps.baseSlot + f)).toBe(false);
          usedSlots.add(ps.baseSlot + f);
        }
      }
      expect(usedSlots.size).toBe(20);

      // Render a frame and verify ViewUniform packing matches exact offsets and values.
      const receipt = renderer.renderFrame({
        width: 128,
        height: 128,
        camera,
        lights,
        objects: [],
      });
      expect(receipt.ok).toBe(true);

      const uboBytes = getLastViewUniformBytes();
      expect(uboBytes).toBeDefined();
      if (uboBytes === undefined || atlas === undefined) return;
      const f = new Float32Array(uboBytes.buffer, uboBytes.byteOffset, uboBytes.byteLength / 4);
      const i32 = new Int32Array(uboBytes.buffer, uboBytes.byteOffset, uboBytes.byteLength / 4);

      // Check spot_shadow_lights[0..7]: maps localSlot -> lightIndex, or -1 for unused slots.
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 0]).toBe(1); // L_A1 -> localSlot 0
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 1]).toBe(2); // L_A2 -> localSlot 1
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 2]).toBe(3); // L_A3 -> localSlot 2
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 3]).toBe(5); // L_C2 -> localSlot 3
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 4]).toBe(7); // L_E7 -> localSlot 4
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 5]).toBe(-1);
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 6]).toBe(-1);
      expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 7]).toBe(-1);

      // Check spot_shadow_vp and spot_shadow_atlas_rect for all 5 spot shadows.
      const cols = 5;
      const rows = 4;
      for (const ss of atlas.spotShadows ?? []) {
        const expectedVp = atlas.vps[ss.atlasSlot];
        expect(expectedVp).toBeDefined();
        const vpOffset = SPOT_SHADOW_VP_FLOAT_OFFSET + ss.localSlot * 16;
        for (let k = 0; k < 16; k++) {
          expect(f[vpOffset + k]).toBeCloseTo(expectedVp?.[k] ?? Number.NaN, 5);
        }
        const rectOffset = SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + ss.localSlot * 4;
        expect(f[rectOffset]).toBeCloseTo((ss.atlasSlot % cols) / cols, 6);
        expect(f[rectOffset + 1]).toBeCloseTo(Math.floor(ss.atlasSlot / cols) / rows, 6);
        expect(f[rectOffset + 2]).toBeCloseTo(1 / cols, 6);
        expect(f[rectOffset + 3]).toBeCloseTo(1 / rows, 6);
      }

      // Distinct spotlights must have distinct VP matrices (not aliasing CSM cascade 0).
      const vp0 = f.subarray(SPOT_SHADOW_VP_FLOAT_OFFSET, SPOT_SHADOW_VP_FLOAT_OFFSET + 16);
      const vp1 = f.subarray(SPOT_SHADOW_VP_FLOAT_OFFSET + 16, SPOT_SHADOW_VP_FLOAT_OFFSET + 32);
      const csm0 = f.subarray(16, 32);
      const diff01 = vp0.some((v, idx) => Math.abs(v - (vp1[idx] ?? 0)) > 1e-4);
      const diff0Csm = vp0.some((v, idx) => Math.abs(v - (csm0[idx] ?? 0)) > 1e-4);
      expect(diff01).toBe(true);
      expect(diff0Csm).toBe(true);

      // Pre-capture preparation must drop the last frame's CSM even when
      // virtual shadows are the only shadow source, and preserve local arrays.
      const onlySun = lights.slice(0, 1);
      expect(renderer.prepareShadowAtlas(camera, onlySun, true)).toBeUndefined();
      expect(renderer.getPrimaryDirShadowTexture()).toBeUndefined();
      const locals = renderer.prepareShadowAtlas(camera, lights, { enabled: true });
      expect(locals?.csmTextureId).toBeUndefined();
      expect(locals?.spotTextureId).toBeDefined();
      expect(locals?.pointTextureId).toBeDefined();
      expect(locals?.spotShadows?.map((s) => s.atlasSlot)).toEqual([0, 1, 2, 3, 4]);
      expect(renderer.prepareShadowAtlas(camera, lights, false)?.csmTextureId).toBeDefined();
    } finally {
      renderer.dispose();
    }
  });

  it('caps SpotLight shadows at 8 slots and assigns 0 in light_extra.w to dropped (>8th) and unshadowed spotlights', () => {
    const { kernel, getLastViewUniformBytes } = createMock4BglKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      shadowMapSize: 1024,
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [csmShadowPlugin]);
    try {
      const camera = createCamera();
      const lights: KernelStandardLightInput[] = [];
      for (let i = 0; i < 10; i++) {
        lights.push(makeSpotLight(i + 1, i - 5, true, 1.0));
      }
      lights.push(makeSpotLight(11, 10, false, 1.0));

      const atlas = renderer.prepareShadowAtlas(camera, lights);
      expect(atlas?.spotShadows?.length).toBe(8);
      expect(atlas?.cascadeCount).toBe(8);

      const receipt = renderer.renderFrame({
        width: 64,
        height: 64,
        camera,
        lights,
        objects: [],
      });
      expect(receipt.ok).toBe(true);

      const uboBytes = getLastViewUniformBytes();
      expect(uboBytes).toBeDefined();
      if (uboBytes === undefined) return;
      const i32 = new Int32Array(uboBytes.buffer, uboBytes.byteOffset, uboBytes.byteLength / 4);
      for (let i = 0; i < 8; i++) {
        expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + i]).toBe(i);
      }
      // 9th, 10th (dropped beyond MAX_SPOT_SHADOW_SLOTS) and 11th (castShadow: false) must not appear.
      const mapped = Array.from({ length: 8 }, (_, s) => i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + s]);
      expect(mapped).not.toContain(8);
      expect(mapped).not.toContain(9);
      expect(mapped).not.toContain(10);
    } finally {
      renderer.dispose();
    }
  });

  it('packs spot shadow uniforms cleanly via helper and preserves secondary directional slot isolation', () => {
    const view = new KernelViewUniform(VIEW_UNIFORM_SLOT_STRIDE);
    const camera = createCamera();
    view.begin(camera);
    const dummyVps = Array.from({ length: 6 }, (_, idx) => {
      const m = new Float32Array(16);
      m[0] = idx + 1;
      m[5] = idx + 2;
      m[10] = idx + 3;
      m[15] = 1;
      return m;
    });
    const lights: KernelStandardLightInput[] = [
      {
        id: 1,
        kind: 'directional',
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 1,
        castShadow: true,
        cascadeCount: 1,
      },
      {
        id: 2,
        kind: 'directional',
        direction: [0.5, -1, 0],
        color: [0.8, 0.8, 1],
        intensity: 0.5,
        castShadow: true,
        cascadeCount: 2,
      },
      makeSpotLight(3, -3, true, 0.75),
      makeSpotLight(4, 3, true, 1.0),
    ];
    const spotShadows = [
      { lightIndex: 2, localSlot: 0, atlasSlot: 2 },
      { lightIndex: 3, localSlot: 1, atlasSlot: 3 },
    ] as const;

    packStandardViewTailUniforms(
      view.f32,
      { width: 256, height: 256, camera, lights },
      [],
      0.04,
      lights[0],
      false,
      false,
      spotShadows,
      dummyVps,
      2,
      2,
    );
    const i32 = new Int32Array(view.f32.buffer, view.f32.byteOffset, view.f32.length);
    expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 0]).toBe(2);
    expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 1]).toBe(3);
    expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 2]).toBe(-1);
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET]).toBe(3); // dummyVps[2][0]
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET + 16]).toBe(4); // dummyVps[3][0]
    expect(view.f32[SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET]).toBeCloseTo(0, 6);
    expect(view.f32[SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + 1]).toBeCloseTo(0.5, 6);
    expect(view.f32[SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + 4]).toBeCloseTo(0.5, 6);
    expect(view.f32[SPOT_SHADOW_ATLAS_RECT_FLOAT_OFFSET + 5]).toBeCloseTo(0.5, 6);

    // Unused spot shadow VP slots remain identity matrices and light indices reset to -1.
    packSpotShadowUniforms(view.f32, [], dummyVps, 2, 2);
    expect(i32[SPOT_SHADOW_LIGHTS_FLOAT_OFFSET + 0]).toBe(-1);
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET]).toBe(1);
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET + 5]).toBe(1);
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET + 10]).toBe(1);
    expect(view.f32[SPOT_SHADOW_VP_FLOAT_OFFSET + 15]).toBe(1);
  });

  it('emits dedicated spot_shadow_lights/vp and Wave D texture_depth_2d_array t_shadow_spot sampling via spot_shadow_for', () => {
    expect(KERNEL_STANDARD_VIEW_UNIFORM).toContain('spot_shadow_lights: array<vec4<i32>, 2>,');
    expect(KERNEL_STANDARD_VIEW_UNIFORM).toContain('spot_shadow_vp: array<mat4x4<f32>, 8>,');
    expect(KERNEL_STANDARD_VIEW_UNIFORM).toContain('spot_shadow_atlas_rect: array<vec4<f32>, 8>,');

    for (const shader of [WGSL_KERNEL_4BGL_PBR, WGSL_KERNEL_4BGL_PBR_SKINNED]) {
      expect(shader).toContain('var t_shadow_spot: texture_depth_2d_array;');
      expect(shader).toContain('fn spot_shadow_for(');
      expect(shader).toContain('fn calc_spot_receiver_plane_gradient(');
      expect(shader).toContain('fn sample_spot_shadow_pcf(');
      expect(shader).toContain('u_view.spot_shadow_vp[spot_idx]');
      expect(shader).toContain('let layer = i32(spot_idx);');
      expect(shader).toContain(
        'shadow_sample_compare_2d_array(t_shadow_spot, tap_uv, layer, tap_d)',
      );
      expect(shader).toContain('shadow_clip.w > 1e-5');
      expect(shader).toContain('let use_plane_grad = (u_view.view_flags.x & 16u) == 0u;');
      expect(shader).toContain(
        'let ue_slope = clamp(sqrt(max(1.0 - nol * nol, 0.0)) / max(nol, 1e-4), 0.0, 2.0);',
      );
      expect(shader).toContain(
        'let tap_d = saturate(base_depth + max(0.0, dot(grad, tap_uv - layer_uv)));',
      );
      expect(shader).toContain('else if (kind == 2u)');
      expect(shader).toContain('let spot_slot = spot_shadow_for(i);');
      expect(shader).toContain(
        'sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy)',
      );
      // Ensure SpotLights never fall back to flags_meta.z / sample_cascade_pcf.
      expect(shader).not.toContain(
        'sample_cascade_pcf(slot, in.world_pos, geom_n, in.pos.xy, false',
      );
    }
  });

  it('computes exact perspective receiver-plane depth gradient and clamps grazing singularities', () => {
    // Column-major perspective VP for a spot light at origin looking along -Z (fov=90deg, near=0.25, far=8.5).
    const near = 0.25;
    const far = 8.5;
    const f = 1.0; // cot(45deg)
    const a = -far / (far - near);
    const b = -(far * near) / (far - near);
    // Column-major mat4: col0=[f,0,0,0], col1=[0,f,0,0], col2=[0,0,a,-1], col3=[0,0,b,0]
    const m = [f, 0, 0, 0, 0, f, 0, 0, 0, 0, a, -1, 0, 0, b, 0] as const;

    const project = (p: readonly [number, number, number]) => {
      const cx = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
      const cy = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
      const cz = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
      const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
      const ndc = [cx / cw, cy / cw, cz / cw] as const;
      return {
        clip: [cx, cy, cz, cw] as const,
        ndc,
        tileUv: [ndc[0] * 0.5 + 0.5, 0.5 - ndc[1] * 0.5] as const,
      };
    };

    const cross3 = (a3: readonly [number, number, number], b3: readonly [number, number, number]) =>
      [
        a3[1] * b3[2] - a3[2] * b3[1],
        a3[2] * b3[0] - a3[0] * b3[2],
        a3[0] * b3[1] - a3[1] * b3[0],
      ] as const;
    const dot3 = (a3: readonly [number, number, number], b3: readonly [number, number, number]) =>
      a3[0] * b3[0] + a3[1] * b3[1] + a3[2] * b3[2];

    const evalGrad = (
      p: readonly [number, number, number],
      n: readonly [number, number, number],
    ) => {
      const { clip, ndc } = project(p);
      const invW = 1 / Math.max(Math.abs(clip[3]), 1e-5);
      const r0 = [m[0], m[4], m[8]] as const;
      const r1 = [m[1], m[5], m[9]] as const;
      const r2 = [m[2], m[6], m[10]] as const;
      const r3 = [m[3], m[7], m[11]] as const;
      const gradU = [
        (r0[0] - ndc[0] * r3[0]) * 0.5 * invW,
        (r0[1] - ndc[0] * r3[1]) * 0.5 * invW,
        (r0[2] - ndc[0] * r3[2]) * 0.5 * invW,
      ] as const;
      const gradV = [
        -(r1[0] - ndc[1] * r3[0]) * 0.5 * invW,
        -(r1[1] - ndc[1] * r3[1]) * 0.5 * invW,
        -(r1[2] - ndc[1] * r3[2]) * 0.5 * invW,
      ] as const;
      const gradZ = [
        (r2[0] - ndc[2] * r3[0]) * invW,
        (r2[1] - ndc[2] * r3[1]) * invW,
        (r2[2] - ndc[2] * r3[2]) * invW,
      ] as const;
      const nzScale = Math.abs(dot3(gradZ, n));
      const uvCross = cross3(gradU, gradV);
      const detN = dot3(uvCross, n);
      const uvCrossLen = Math.hypot(uvCross[0], uvCross[1], uvCross[2]);
      const numX = dot3(cross3(gradV, n), gradZ);
      const numY = dot3(cross3(n, gradU), gradZ);
      const denom = Math.max(Math.abs(detN), uvCrossLen * 0.0872665);
      const sign = detN >= 0 ? 1 : -1;
      return { dzDu: (numX * sign) / denom, dzDv: (numY * sign) / denom, nzScale };
    };

    // Plane x + z = -4 (normal = normalize([1, 0, 1])) at p = [0, 0, -4].
    const invSqrt2 = Math.SQRT1_2;
    const p0 = [0, 0, -4] as const;
    const n45 = [invSqrt2, 0, invSqrt2] as const;
    const analytical = evalGrad(p0, n45);

    // Finite-difference along the plane tangent t = [1, 0, -1] (pure u motion, dv = 0).
    const eps = 1e-4;
    const pPlus = project([eps, 0, -4 - eps]);
    const pMinus = project([-eps, 0, -4 + eps]);
    const fdDzDu = (pPlus.ndc[2] - pMinus.ndc[2]) / (pPlus.tileUv[0] - pMinus.tileUv[0]);

    expect(analytical.dzDu).toBeCloseTo(fdDzDu, 4);
    expect(analytical.dzDv).toBeCloseTo(0, 6);
    expect(analytical.nzScale).toBeGreaterThan(0);

    // Grazing surface nearly parallel to the light ray (det_n -> 0): clamped cleanly without NaN/Inf.
    const grazing = evalGrad(p0, [1, 0, 0]);
    expect(Number.isFinite(grazing.dzDu)).toBe(true);
    expect(Number.isFinite(grazing.dzDv)).toBe(true);
    expect(Math.abs(grazing.dzDu)).toBeLessThan(10);
  });
});
