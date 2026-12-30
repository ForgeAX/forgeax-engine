import { SCENE_VELOCITY_WRITER_WGSL } from '@forgeax/engine-shader/feature-scene-velocity';
import type {
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addOpaqueScenePass,
  addTransparentScenePass,
  buildForwardDepthPrepassCustomWgsl,
  FALLBACK_SCENE_CLUSTER_OFFSET,
  FALLBACK_SCENE_UBO_FLOATS,
  packFallbackSceneUniform,
  WGSL_FORWARD_DEPTH_POSITION_ONLY,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
  WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
  WGSL_FORWARD_SHADOW_PROJECTION,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import type {
  KernelAssetApi,
  KernelBufferDesc,
  KernelOwnedAssetApi,
  KernelShaderProgramDesc,
  KernelTextureDesc,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, TEXTURE_FORMAT_RGBA16_FLOAT } from '../dynamic-texture.js';
import { kernelErr, ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import {
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
  withSlotWgslProviders,
} from '../graph/render-plugin-host.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { oitPlugin } from '../plugins/oit.js';

const testSlots = new RenderPluginSlotRegistry();
mountRenderPluginsSync(testSlots, [deferredPipelinePlugin]);

import type {
  KernelGraphFrameResources,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import {
  KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS,
  KernelClusterLightingBuilder,
} from '../pipeline/cluster-lighting.js';
import { createDepthPyramidKernelFeature } from '../pipeline/features/depth-pyramid-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import { createGtaoKernelFeature } from '../pipeline/features/gtao-feature.js';
import { createLightShaftBloomKernelFeature } from '../pipeline/features/light-shafts-feature.js';
import {
  buildKernel4BglCustomSurfaceWgsl,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_SKINNED_NO_EXTRAS,
  WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
  WGSL_KERNEL_DEFERRED_LIGHTING,
  WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS,
  WGSL_KERNEL_UNIFORM_PBR,
} from '../pipeline/shaders.js';
import {
  buildKernel4BglCustomShadowCasterWgsl,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
} from '../pipeline/shared-shaders.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { createStandardResources } from '../pipeline/standard-renderer-resources.js';

const GPU_BUF_STORAGE = 0x80;
const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createRecordingAssets(options?: { readonly rejectMsaaDepthShader?: boolean }) {
  let nextId = 1;
  const shaders: { readonly id: number; readonly desc: KernelShaderProgramDesc }[] = [];
  const textures: {
    readonly id: number;
    readonly desc: KernelTextureDesc;
    readonly initBytes: Uint8Array | undefined;
  }[] = [];
  const buffers: { readonly id: number; readonly desc: KernelBufferDesc }[] = [];
  const assets = {
    registerShaderProgram(desc: KernelShaderProgramDesc) {
      if (
        options?.rejectMsaaDepthShader === true &&
        desc.code.includes('texture_depth_multisampled_2d')
      ) {
        return kernelErr(
          'kernel-capability-unsupported',
          'test.webgl2-assets',
          'no texture_depth_multisampled_2d on WebGL2',
          `rejected ${desc.label ?? 'unnamed'}`,
        );
      }
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, desc });
      return ok(id);
    },
    destroyShaderProgram() {},
    createTexture(desc: KernelTextureDesc, initBytes?: Uint8Array) {
      const id = nextId++ as TextureId;
      textures.push({ id, desc, initBytes: initBytes ? new Uint8Array(initBytes) : undefined });
      return ok(id);
    },
    destroyTexture() {},
    createDynamicTexture() {
      return ok(nextId++ as TextureId);
    },
    destroyDynamicTexture() {},
    createSampler() {
      return ok(nextId++ as SamplerId);
    },
    destroySampler() {},
    createBuffer(desc: KernelBufferDesc) {
      const id = nextId++ as BufferId;
      buffers.push({ id, desc });
      return ok(id);
    },
    destroyBuffer() {},
    writeBuffer() {
      return ok(undefined);
    },
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
  return { assets, shaders, textures, buffers };
}

function captureFallbackMaterialFlags(
  draw: Partial<KernelUniformFallbackDraw>,
  transparent: boolean,
): number {
  const colorHandle = { id: 1, name: 'color', format: 'rgba16float' } as KernelGraphTextureHandle;
  const depthHandle = { id: 2, name: 'depth', format: 'depth32float' } as KernelGraphTextureHandle;
  let capturedDesc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame> | undefined;
  const mockBuilder = {
    addRasterPass(_name: string, desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>) {
      capturedDesc = desc;
      return ok(undefined);
    },
  };
  if (transparent) {
    addTransparentScenePass(
      mockBuilder as unknown as Parameters<typeof addTransparentScenePass>[0],
      [colorHandle],
      undefined,
      false,
      depthHandle,
      undefined,
      false,
      false,
    );
  } else {
    addOpaqueScenePass(
      mockBuilder as unknown as Parameters<typeof addOpaqueScenePass>[0],
      [colorHandle],
      undefined,
      false,
      depthHandle,
      undefined,
      false,
      false,
      false,
      false,
    );
  }
  const writtenUniforms: Float32Array[] = [];
  const mockBindingBuilder = {
    bindUniformSlice() {
      return mockBindingBuilder;
    },
    bindTexture() {
      return mockBindingBuilder;
    },
    bindTextureView() {
      return mockBindingBuilder;
    },
    bindDynamicTexture() {
      return mockBindingBuilder;
    },
    bindSampler() {
      return mockBindingBuilder;
    },
    finish() {
      return 1 as BindingSetId;
    },
  };
  const mockRes = {
    writeUniform(bytes: Uint8Array) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      writtenUniforms.push(new Float32Array(copy.buffer));
      return { offset: 0, length: bytes.byteLength };
    },
    beginBindingSet() {
      return mockBindingBuilder;
    },
    bindTexture() {},
  } as unknown as KernelGraphFrameResources;

  const fullDraw: KernelUniformFallbackDraw = {
    meshId: 1 as MeshId,
    indexCount: 3,
    vertexCount: 3,
    isUint32Index: false,
    firstIndex: 0,
    baseVertex: 0,
    firstVertex: 0,
    worldMatrix: IDENT_MAT4,
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    roughness: 0.5,
    metallic: 0.0,
    transparent,
    masked: false,
    ...draw,
  };
  const frame = {
    supportsScene4Bgl: false,
    customOpaqueDraws: [],
    customTransparentDraws: [],
    fallbackDraws: [fullDraw],
    fallbackSkinOffsets: [0],
    fallbackSceneUboBytes: new Uint8Array(64),
    defaultWhiteTexture: 1 as TextureId,
    defaultFlatNormalTexture: 2 as TextureId,
    defaultShadowTexture: 3 as TextureId,
    defaultEnvCubeTexture: 4 as TextureId,
    defaultMaterialSampler: 1 as SamplerId,
    defaultShadowSampler: 2 as SamplerId,
    shaders: { uniformPbrInstanced: 0 as ShaderProgramId },
  } as unknown as KernelStandardPipelineFrame;

  capturedDesc?.prepare?.(frame, mockRes);
  // First uniform write is fallbackSceneUboBytes; second write is 44-float per-draw UBO where float[27] is packed material flags.
  const drawUbo = writtenUniforms.find((arr) => arr.length === 64 || arr.length === 44);
  if (drawUbo === undefined) throw new Error('Expected 64-float fallback draw UBO');
  return drawUbo[27] ?? -1;
}

describe('Wave A capability plumbing, BGL trimming, and WGSL invariance contracts', () => {
  it('CAP-P0-4: forwardExtras: false strips Group 2 bindings 17..21 from forward, custom, and deferred shaders', () => {
    const noExtrasShaders: readonly { readonly name: string; readonly code: string }[] = [
      { name: '4BGL_PBR_NO_EXTRAS', code: WGSL_KERNEL_4BGL_PBR_NO_EXTRAS },
      { name: '4BGL_PBR_SKINNED_NO_EXTRAS', code: WGSL_KERNEL_4BGL_PBR_SKINNED_NO_EXTRAS },
      { name: '4BGL_PBR_OPAQUE_NO_EXTRAS', code: WGSL_KERNEL_4BGL_PBR_OPAQUE_NO_EXTRAS },
      {
        name: '4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS',
        code: WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS,
      },
      {
        name: '4BGL_PBR_FORWARD_SUN_SHADOW_NO_EXTRAS',
        code: WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW_NO_EXTRAS,
      },
      { name: 'DEFERRED_LIGHTING_NO_EXTRAS', code: WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS },
      {
        name: 'DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS',
        code: WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS,
      },
      {
        name: 'DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS',
        code: WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS,
      },
      {
        name: 'DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS',
        code: WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS,
      },
      {
        name: 'CUSTOM_SURFACE_NO_EXTRAS',
        code: buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          fsSurfaceWgsl: '',
          forwardExtras: false,
        }),
      },
    ];

    for (const entry of noExtrasShaders) {
      for (const b of [17, 18, 19, 20, 21]) {
        expect(entry.code, `${entry.name} must omit @group(2) @binding(${b})`).not.toMatch(
          new RegExp(`@group\\(2\\)\\s*@binding\\(${b}\\)`),
        );
      }
      expect(entry.code, entry.name).not.toContain('var t_hzb:');
      expect(entry.code, entry.name).not.toContain('var t_ssr_history:');
      expect(entry.code, entry.name).not.toContain('var t_ssao_mask:');
      expect(entry.code, entry.name).not.toContain('var t_reflection_probes:');
      expect(entry.code, entry.name).not.toContain('var<uniform> u_reflection_probes:');
    }

    // Contrast: full `forwardExtras: true` retains bindings 17..21 (forward) and 20..21 (deferred).
    for (const b of [17, 18, 19, 20, 21]) {
      expect(WGSL_KERNEL_4BGL_PBR).toMatch(new RegExp(`@group\\(2\\)\\s*@binding\\(${b}\\)`));
    }
    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toMatch(/@group\(2\)\s*@binding\(20\)/);
    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toMatch(/@group\(2\)\s*@binding\(21\)/);

    // createStandardResources with supportsForwardExtras = false materializes NO_EXTRAS shaders.
    const rec = createRecordingAssets();
    const res = createStandardResources(
      rec.assets,
      true,
      'rgba16float',
      'rgba8unorm',
      false,
      undefined,
      undefined,
      'rgba16float',
      false,
      true,
      withSlotWgslProviders(testSlots, {}),
    ).unwrap();
    expect(res.materialPrograms.pbr).toBeGreaterThan(0);
    expect(res.materialPrograms.pbrOpaque).toBeGreaterThan(0);
    expect(res.shaders.deferredLighting).toBeGreaterThan(0);
    for (const s of rec.shaders) {
      expect(s.desc.code, s.desc.label).not.toMatch(/@group\(2\)\s*@binding\((17|18|19|20|21)\)/);
    }
  });

  it('CAP-P0-6: packFallbackMaterialFlags separates doubleSided from bit 0 and packs bits 7/10/12/13 without collisions', () => {
    // Opaque doubleSided MUST NOT set bit 0 (`is_transparent`).
    const doubleSidedOpaque = captureFallbackMaterialFlags({ doubleSided: true }, false);
    expect(doubleSidedOpaque & 1).toBe(0);
    expect(doubleSidedOpaque).toBe(0);

    // Individual flag bits match WGSL_KERNEL_UNIFORM_PBR bit layout.
    expect(captureFallbackMaterialFlags({}, true) & 1).toBe(1);
    expect(captureFallbackMaterialFlags({ masked: true }, false)).toBe(2);
    expect(captureFallbackMaterialFlags({ flatShading: true }, false)).toBe(128);
    expect(captureFallbackMaterialFlags({ premultipliedAlpha: true }, true)).toBe(1 | 1024);
    expect(captureFallbackMaterialFlags({ blendMode: 'premultiplied' }, true)).toBe(1 | 1024);
    expect(captureFallbackMaterialFlags({ mirroredFrontFace: true }, false)).toBe(4096);
    expect(captureFallbackMaterialFlags({ additive: true }, true)).toBe(1 | 8192);
    expect(captureFallbackMaterialFlags({ blendMode: 'additive' }, true)).toBe(1 | 8192);

    // Combined bits pack orthogonally with zero collisions.
    const combined = captureFallbackMaterialFlags(
      {
        masked: true,
        normalTexId: 9 as TextureId,
        unlit: true,
        flipYBaseColor: true,
        vertexColors: true,
        fog: false,
        flatShading: true,
        premultipliedAlpha: true,
        mirroredFrontFace: true,
        additive: true,
        hasAlphaTexture: true,
        alphaTextureChannel: 2,
      },
      true,
    );
    expect(combined).toBe(
      1 | 2 | 4 | 8 | 16 | 32 | 64 | 128 | 1024 | 4096 | 8192 | 32768 | (2 << 16),
    );

    // Uniform PBR shader decodes the exact same bit positions.
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let is_transparent = (mat_flags & 1u) != 0u;');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let use_flat = (mat_flags & 128u) != 0u');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let is_premul = (mat_flags & 1024u) != 0u;');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'let eff_front = is_front != ((mat_flags & 4096u) != 0u);',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let is_additive = (mat_flags & 8192u) != 0u;');
  });

  it('CAP-P0-7: encodes RectAreaLight as kind 3 (not 0 directional) with unbounded range in fallback UBO and cluster texture', () => {
    const lights: readonly KernelStandardLightInput[] = [
      {
        id: 1,
        kind: 'rect',
        position: [1, 2, 3],
        direction: [0, 0, -1],
        color: [1, 0.9, 0.8],
        intensity: 10,
        range: 4.5, // half-width on rect lights
      },
      {
        id: 2,
        kind: 'point',
        position: [-2, 1, 0],
        color: [0.2, 0.5, 1],
        intensity: 6,
        range: 12,
      },
      {
        id: 3,
        lightingChannels: 4,
        kind: 'spot',
        position: [0, 4, 0],
        direction: [0, -1, 0],
        color: [0.9, 1, 0.3],
        intensity: 8,
        range: 15,
        outerConeCos: 0.7,
        innerConeCos: 0.85,
      },
      {
        id: 4,
        kind: 'directional',
        direction: [-0.5, -1, -0.3],
        color: [1, 1, 1],
        intensity: 3,
      },
    ];

    // 1. Uniform fallback scene UBO (`standard-fallback-uniforms.ts`)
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
          position: [0, 1, 5],
        },
        lights,
      },
      undefined,
      {
        hasShadow: false,
        hasContactMask: false,
        shadowMapSize: 0,
        spotShadowSlots: [{ lightIndex: 2, slot: 1 }],
      },
    );
    // The direct UBO groups directionals first, then locals in source order.
    const words = new Uint32Array(ubo.buffer);
    expect(words[FALLBACK_SCENE_CLUSTER_OFFSET + 19]).toBe(1);
    expect(ubo[136 + 12]).toBe(0); // directional
    expect(ubo[136 + 16 + 12]).toBe(3); // rect
    expect(ubo[136 + 16 + 3]).toBe(0); // half-width does not clamp attenuation
    expect(ubo[136 + 2 * 16 + 12]).toBe(1); // point
    expect(ubo[136 + 2 * 16 + 3]).toBe(12);
    expect(ubo[136 + 3 * 16 + 12]).toBe(2); // spot
    const spotMeta = 136 + 32 * 16 + 3 * 4;
    expect(words[spotMeta]).toBe(4);
    expect(words[spotMeta + 1]).toBe(2); // original spot row 2, atlas slot 1 + 1

    // 2. WebGL2 clustered fallback texture (`cluster-lighting.ts`)
    const cluster = new KernelClusterLightingBuilder();
    cluster.build(
      lights,
      {
        view: IDENT_MAT4,
        proj: IDENT_MAT4,
        viewProj: IDENT_MAT4,
        position: [0, 1, 5],
        near: 0.1,
        far: 100,
      },
      128,
      128,
    );
    const meta = cluster.packFallbackTexture(lights);
    expect(meta.active).toBe(true);
    const bytes = cluster.getFallbackTextureBytes(meta.height);
    const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    expect(f32[0 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 12]).toBe(3); // rect -> kind 3
    expect(f32[0 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 3]).toBe(0); // rect unbounded range
    expect(f32[1 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 12]).toBe(1); // point
    expect(f32[1 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 3]).toBe(12);
    expect(f32[2 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 12]).toBe(2); // spot
    expect(f32[3 * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 12]).toBe(0); // directional
  });

  it('CAP-P0-8: lazily registers MSAA depth shaders and never compiles texture_depth_multisampled_2d when !supportsScene4Bgl', () => {
    const rec = createRecordingAssets({ rejectMsaaDepthShader: true });

    // All 3 features must construct cleanly without compiling any `texture_depth_multisampled_2d` shader.
    const gtao = createGtaoKernelFeature(rec.assets, { supportsMsaaDepth: false }).unwrap();
    const pyramid = createDepthPyramidKernelFeature(rec.assets, {
      supportsMsaaDepth: false,
    }).unwrap();
    const shafts = createLightShaftBloomKernelFeature(rec.assets, {
      supportsMsaaDepth: false,
      enabled: true,
    }).unwrap();

    // Even with default options (supportsMsaaDepth omitted), MSAA shaders must remain lazy at init!
    const lazyRec = createRecordingAssets({ rejectMsaaDepthShader: true });
    const lazyGtao = createGtaoKernelFeature(lazyRec.assets).unwrap();
    const lazyPyramid = createDepthPyramidKernelFeature(lazyRec.assets).unwrap();
    const lazyShafts = createLightShaftBloomKernelFeature(lazyRec.assets).unwrap();

    try {
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
      expect(
        lazyRec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d')),
      ).toBe(false);

      // Install and record a 4x MSAA frame with `supportsScene4Bgl: false` (WebGL2) — still 0 MSAA depth shaders!
      shafts.setParams({
        lights: [
          {
            lightEntityId: 1,
            direction: [0, 0, 1],
            bloomTint: [1, 1, 1],
            bloomScale: 0.2,
            bloomThreshold: 0,
            bloomMaxBrightness: 100,
            occlusionDepthRange: 1000,
          },
        ],
        manualExposure: 1,
        autoExposureActive: false,
      });
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sceneDepth = builder
        .createTexture('scene-depth', { format: 'depth32float', sampleCount: 4 })
        .unwrap();
      const resolvedDepth = builder
        .createTexture('resolved-depth', { format: 'depth32float' })
        .unwrap();
      const out = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
      builder
        .addRasterPass('seed-targets', {
          colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      builder
        .addRasterPass('seed-resolved', {
          colorAttachments: [],
          depthAttachment: {
            target: resolvedDepth,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 0,
          },
          encode() {},
        })
        .unwrap();
      const extras: Record<string, KernelGraphTextureHandle> = { resolvedDepth };
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        resolvedDepth,
        currentColor: sceneColor,
        outputTarget: out,
        extras,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(k, h) {
          extras[k] = h;
        },
      };

      expect(gtao.feature.install(builder, targets).ok).toBe(true);
      expect(pyramid.feature.install(builder, targets).ok).toBe(true);
      expect(shafts.feature.install(builder, targets).ok).toBe(true);

      const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
      const recorder = new FrameRecorder();
      compiled.record(recorder, {
        width: 64,
        height: 64,
        sampleCount: 4,
        supportsScene4Bgl: false,
        compositeOnly: false,
        camera: { view: IDENT_MAT4, proj: IDENT_MAT4, viewProj: IDENT_MAT4, position: [0, 0, 5] },
      } as unknown as KernelStandardPipelineFrame);

      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
    } finally {
      gtao.dispose();
      pyramid.dispose();
      shafts.dispose();
      lazyGtao.dispose();
      lazyPyramid.dispose();
      lazyShafts.dispose();
    }
  });

  it('CAP-P0-10: Froxel Volumetric Fog allocates 0 GPU_BUF_STORAGE buffers and installs cleanly as inactive when supportsCompute is false', () => {
    const noCompute = createRecordingAssets();
    const fogOff = createFroxelVolumetricFogFeature(noCompute.assets, {
      supportsCompute: false,
      enabled: true,
      density: 0.05,
    }).unwrap();
    try {
      // Zero storage buffers and zero compute shaders allocated on WebGL2 / !supportsCompute.
      expect(noCompute.buffers.filter((b) => (b.desc.usage & GPU_BUF_STORAGE) !== 0)).toEqual([]);
      expect(noCompute.shaders.filter((s) => s.desc.computeEntryPoint !== undefined)).toEqual([]);

      fogOff.setGlobalFog({ density: 0.08, albedo: [0.8, 0.8, 0.9] });
      fogOff.setLightFunctionAtlas({
        uvSpan: 0.5,
        formatFlags: 0,
        primaryDirLfIndex: 1,
        infoBytes: new Uint8Array(80),
        revision: 1,
      });
      expect(noCompute.buffers.filter((b) => (b.desc.usage & GPU_BUF_STORAGE) !== 0)).toEqual([]);

      // Installs cleanly into a graph with 0 volumetric passes emitted.
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sc = builder.createTexture('sc', { format: 'rgba16float' }).unwrap();
      const sd = builder.createTexture('sd', { format: 'depth32float' }).unwrap();
      const out = builder.importSurface('surf', { format: 'rgba8unorm' }).unwrap();
      builder
        .addRasterPass('main', {
          colorAttachments: [{ target: sc, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sd, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const targets: MutableKernelPipelineTargets = {
        sceneColor: sc,
        sceneDepth: sd,
        currentColor: sc,
        outputTarget: out,
        extras: {},
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra() {},
      };
      expect(fogOff.feature.install(builder, targets).ok).toBe(true);
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      expect(info.passes.some((p) => p.name.startsWith('volume-'))).toBe(false);
    } finally {
      fogOff.dispose();
    }

    // Contrast: compute-capable backend allocates storage buffers for volumetric fog.
    const withCompute = createRecordingAssets();
    const fogOn = createFroxelVolumetricFogFeature(withCompute.assets, {
      supportsCompute: true,
      enabled: true,
      density: 0.05,
    }).unwrap();
    try {
      expect(
        withCompute.buffers.filter((b) => (b.desc.usage & GPU_BUF_STORAGE) !== 0).length,
      ).toBeGreaterThan(0);
    } finally {
      fogOn.dispose();
    }
  });

  it('CAP-P0-11: defaultFlatNormalTexture uses rgba8unorm when !supportsScene4Bgl and rgba16float on WebGPU', () => {
    const glRec = createRecordingAssets();
    createStandardResources(glRec.assets, false, 'rgba16float', 'rgba8unorm', false).unwrap();
    const glFlatTex = glRec.textures.find((t) => t.desc.label === 'standard.default-flat-normal');
    expect(glFlatTex).toBeDefined();
    expect(glFlatTex?.desc.format).toBe(TEXTURE_FORMAT_RGBA8_UNORM);
    expect(Array.from(glFlatTex?.initBytes ?? [])).toEqual([128, 128, 255, 255]);

    const gpuRec = createRecordingAssets();
    createStandardResources(gpuRec.assets, true, 'rgba16float', 'rgba8unorm', false).unwrap();
    const gpuFlatTex = gpuRec.textures.find((t) => t.desc.label === 'standard.default-flat-normal');
    expect(gpuFlatTex).toBeDefined();
    expect(gpuFlatTex?.desc.format).toBe(TEXTURE_FORMAT_RGBA16_FLOAT);
    expect(gpuFlatTex?.initBytes?.byteLength).toBe(8);
  });

  it('V2P-P0-1 & V2P-P0-4: enforces @invariant on clip positions and @interpolate(flat) on per-object varyings across depth, shadow, velocity, FSS, and PBR shaders', () => {
    const invariantShaders: readonly { readonly name: string; readonly code: string }[] = [
      { name: 'WGSL_FORWARD_DEPTH_POSITION_ONLY', code: WGSL_FORWARD_DEPTH_POSITION_ONLY },
      { name: 'WGSL_FORWARD_DEPTH_PREPASS_MASKED', code: WGSL_FORWARD_DEPTH_PREPASS_MASKED },
      {
        name: 'WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED',
        code: WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
      },
      {
        name: 'buildForwardDepthPrepassCustomWgsl',
        code: buildForwardDepthPrepassCustomWgsl({ skinned: false, extraVec4Count: 0 }),
      },
      { name: 'WGSL_KERNEL_DEPTH_PREPASS', code: WGSL_KERNEL_DEPTH_PREPASS },
      { name: 'WGSL_KERNEL_DEPTH_PREPASS_SKINNED', code: WGSL_KERNEL_DEPTH_PREPASS_SKINNED },
      { name: 'WGSL_KERNEL_FALLBACK_DEPTH', code: WGSL_KERNEL_FALLBACK_DEPTH },
      { name: 'WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED', code: WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED },
      { name: 'WGSL_KERNEL_FALLBACK_DEPTH_SKINNED', code: WGSL_KERNEL_FALLBACK_DEPTH_SKINNED },
      { name: 'WGSL_KERNEL_SHADOW_DEPTH', code: WGSL_KERNEL_SHADOW_DEPTH },
      { name: 'WGSL_KERNEL_SHADOW_SKINNED', code: WGSL_KERNEL_SHADOW_SKINNED },
      { name: 'WGSL_KERNEL_SHADOW_MASKED', code: WGSL_KERNEL_SHADOW_MASKED },
      { name: 'WGSL_KERNEL_SHADOW_MASKED_SKINNED', code: WGSL_KERNEL_SHADOW_MASKED_SKINNED },
      {
        name: 'buildKernel4BglCustomShadowCasterWgsl',
        code: buildKernel4BglCustomShadowCasterWgsl({ skinned: false, extraVec4Count: 0 }),
      },
      { name: 'SCENE_VELOCITY_WRITER_WGSL', code: SCENE_VELOCITY_WRITER_WGSL },
      { name: 'WGSL_FORWARD_SCREEN_SHADOW_RECEIVER', code: WGSL_FORWARD_SCREEN_SHADOW_RECEIVER },
      { name: 'WGSL_KERNEL_4BGL_PBR', code: WGSL_KERNEL_4BGL_PBR },
      { name: 'WGSL_KERNEL_4BGL_PBR_OPAQUE', code: WGSL_KERNEL_4BGL_PBR_OPAQUE },
      { name: 'WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE', code: WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE },
      { name: 'WGSL_KERNEL_UNIFORM_PBR', code: WGSL_KERNEL_UNIFORM_PBR },
    ];

    for (const entry of invariantShaders) {
      expect(entry.code, `${entry.name} missing @invariant clip position`).toMatch(
        /@invariant\s+@builtin\(position\)|@builtin\(position\)\s+@invariant/,
      );
    }

    // Flat interpolation on per-object / integer / constant varyings (V2P-P0-4).
    expect(WGSL_FORWARD_DEPTH_PREPASS_MASKED).toMatch(/@interpolate\(flat\)\s+tint_a/);
    expect(WGSL_FORWARD_DEPTH_PREPASS_MASKED).toMatch(/@interpolate\(flat\)\s+lod_fade/);
    expect(WGSL_KERNEL_SHADOW_MASKED).toMatch(/@interpolate\(flat\)\s+alpha_mul/);
    expect(WGSL_KERNEL_SHADOW_MASKED_SKINNED).toMatch(/@interpolate\(flat\)\s+alpha_mul/);
    expect(buildKernel4BglCustomShadowCasterWgsl({ skinned: false, extraVec4Count: 0 })).toMatch(
      /@interpolate\(flat\)\s+alpha_mul/,
    );
    expect(WGSL_FORWARD_SCREEN_SHADOW_RECEIVER).toMatch(/@interpolate\(flat\)\s+tint/);
    expect(WGSL_FORWARD_SCREEN_SHADOW_RECEIVER).toMatch(/@interpolate\(flat\)\s+obj_meta/);
    expect(WGSL_FORWARD_SHADOW_PROJECTION).toMatch(/@interpolate\(flat\)\s+lightSlot/);
    expect(WGSL_KERNEL_4BGL_PBR).toMatch(/@interpolate\(flat\)\s+tint/);
    expect(WGSL_KERNEL_4BGL_PBR).toMatch(/@interpolate\(flat\)\s+obj_meta/);
    expect(WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE).toMatch(/@interpolate\(flat\)\s+color/);
    expect(WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE).toMatch(/@interpolate\(flat\)\s+lod_fade/);
  });

  it('strips unsupported group-2 forward extras even on custom layoutFamilyId=0 shaders when supportsForwardExtras=false', () => {
    const rec = createRecordingAssets();
    const fakeKernel = {
      assets: rec.assets,
      supportsScene4Bgl: () => true,
      supportsCompute: () => true,
      supportsForwardExtras: () => false,
      supportsExtendedLighting: () => false,
      supportsCubeArrayDepth: () => true,
      supportsFloat16Filterable: () => true,
      supportsR16FloatRenderable: () => true,
      supportsRg16FloatRenderable: () => true,
      supportsRgba16FloatRenderable: () => true,
      supportsStorageTexture: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      submitFrame: () => ok({ submittedPassCount: 1, mergedPassCount: 0, commandWordCount: 0 }),
    };
    const created = KernelStandardSceneRenderer.create(fakeKernel as never, {
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const wgslWithExtras = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      forwardExtras: true,
      extraVec4Count: 1,
      helperWgsl:
        'fn eval_custom_surface(uv: vec2<f32>, world_pos: vec3<f32>, world_n: vec3<f32>) -> vec4<f32> { return vec4<f32>(1.0); }',
    });
    expect(wgslWithExtras).toContain('@group(2) @binding(17) var t_hzb');
    const reg = created.value.registerCustomShader('custom.layout0.extras', wgslWithExtras, {
      layoutFamilyId: 0,
      bindGroupLayouts: [[], [], [], []],
      colorFormats: ['rgba16float'],
    });
    expect(reg.ok).toBe(true);
    const compiled = rec.shaders.find((s) => s.desc.label?.includes('custom.layout0.extras'));
    expect(compiled).toBeDefined();
    expect(compiled?.desc.code).not.toContain('t_hzb');
    expect(compiled?.desc.code).not.toContain('t_ssr_history');
    expect(compiled?.desc.code).not.toContain('t_ssao_mask');
    expect(compiled?.desc.code).not.toContain('u_reflection_probes');
    created.value.dispose();
  });
});

it('selects the live joint stream on a shared parent and in shadow, depth and OIT programs', () => {
  const rec = createRecordingAssets();
  const slots = new RenderPluginSlotRegistry();
  const resources = createStandardResources(
    rec.assets,
    false,
    'rgba16float',
    'rgba8unorm',
    false,
    undefined,
    undefined,
    'rgba16float',
    false,
    false,
    withSlotWgslProviders(slots, {}),
  ).unwrap();
  const before = rec.shaders.length;
  expect(resources.getUniformPbrOitShader('skinned-oit', 0, true)).toBe(0);
  expect(rec.shaders).toHaveLength(before);
  mountRenderPluginsSync(slots, [oitPlugin]);
  const mesh = { vertexStrideBytes: 52, hasExternalVb: false };
  const parent = resources.getStandardParent(0);
  const resolve = () =>
    parent.uniformProgram('opaque-skinned', 0, undefined, 0, false, false, false, {
      skinMesh: mesh,
    });
  const packed = resolve();
  const ids = [
    packed,
    resources.shaders.fallbackPrepassSingleWeight,
    resources.shaders.fallbackPrepassMaskedSingleWeight,
    resources.shaders.fallbackShadowSingleWeight,
    resources.shaders.fallbackShadowMaskedSingleWeight,
    resources.getUniformPbrOitShader('skinned-oit', 0, true),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    const desc = rec.shaders.find((s) => s.id === id)?.desc;
    const layout = desc?.vertexBufferLayouts?.[0];
    expect(layout?.arrayStride).toBe(52);
    expect(Array.from(layout?.attributes ?? []).slice(4)).toEqual([
      { shaderLocation: 4, offset: 48, format: 'uint8x4' },
    ]);
    expect(desc?.code).toContain('@location(4) packed_joints: vec4<u32>');
    expect(desc?.code).not.toContain('@location(5) weights');
  }
  mesh.hasExternalVb = true;
  const generic = resolve();
  expect(generic).not.toBe(packed);
  expect(
    rec.shaders.find((s) => s.id === generic)?.desc.vertexBufferLayouts?.[0]?.arrayStride,
  ).toBe(80);
  const genericOit = resources.getUniformPbrOitShader('skinned-oit', 0);
  expect(genericOit).not.toBe(ids.at(-1));
  expect(
    rec.shaders.find((s) => s.id === genericOit)?.desc.vertexBufferLayouts?.[0]?.arrayStride,
  ).toBe(80);
  expect(resources.getUniformPbrOitShader('skinned-oit', 0, true)).toBe(ids.at(-1));
  mesh.hasExternalVb = false;
  expect(resolve()).toBe(packed);
});
