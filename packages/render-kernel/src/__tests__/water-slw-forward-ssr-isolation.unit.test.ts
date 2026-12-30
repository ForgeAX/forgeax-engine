import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import type {
  KernelGraphTextureHandle,
  KernelRasterPassDescriptor,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  CullId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { addRenderPathMidAndTransparentPhase } from '../render-paths/stages/common-passes.js';
import {
  allocateDesktopForwardTargets,
  type KernelStandardPipelineRuntimeDeps,
} from '../render-paths/stages/targets.js';

const VIEW_UNIFORM_BYTES = 2048;
const SSR_PARAMS_X_F32_OFFSET = 468;
const SSR_PROJ_META_W_F32_OFFSET = 475;
const SUBSURFACE_META_W_U32_OFFSET = 511;

interface CapturedSlwPass {
  readonly desc: KernelRasterPassDescriptor<KernelStandardPipelineFrame>;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly contactMask: KernelGraphTextureHandle;
  readonly forwardHzb: KernelGraphTextureHandle;
}

function buildForwardSlwMidPhase(opts: {
  readonly slwDeferredQueues?: KernelStandardPipelineRuntimeDeps['slwDeferredQueues'];
  readonly forwardInlineSsr?: boolean;
  readonly withDynamicGiGi?: boolean;
  readonly withDynamicGiSecInstaller?: boolean;
  readonly isDynamicGiReflActive?: () => boolean;
}): {
  readonly captured: CapturedSlwPass;
  readonly dynamicGiGiTex: KernelGraphTextureHandle | undefined;
  readonly secFrontDepthTex: KernelGraphTextureHandle;
  readonly secReflTex: KernelGraphTextureHandle;
  readonly secInstallCount: () => number;
} {
  const inner = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  let slwPassDesc: KernelRasterPassDescriptor<KernelStandardPipelineFrame> | undefined;

  const proxy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'addRasterPass') {
        return (name: string, desc: KernelRasterPassDescriptor<KernelStandardPipelineFrame>) => {
          if (name === 'water-slw-inner-color') slwPassDesc = desc;
          return target.addRasterPass(name, desc);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

  const topology: KernelStandardGraphTopology = {
    supportsScene4Bgl: true,
    supportsCompute: true,
    deferredPath: false,
    hasWaterSlw: true,
    forwardInlineSsr: opts.forwardInlineSsr ?? true,
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    surfaceWidth: 128,
    surfaceHeight: 128,
  };
  const deps: KernelStandardPipelineRuntimeDeps = {
    ...(opts.slwDeferredQueues !== undefined ? { slwDeferredQueues: opts.slwDeferredQueues } : {}),
  };

  const allocated = allocateDesktopForwardTargets(proxy, topology, [], deps).unwrap();
  const contactMask = proxy
    .createTexture('test-fwd-contact-mask', { format: 'rgba8unorm' })
    .unwrap();
  const forwardHzb = proxy.createTexture('test-fwd-prewater-hzb', { format: 'r32float' }).unwrap();
  const waterBackdrop = proxy
    .createTexture('test-water-backdrop', { format: 'rgba16float' })
    .unwrap();
  const secFrontDepthTex = proxy
    .createTexture('test-dynamic-gi-sec-front-depth', { format: 'r32float' })
    .unwrap();
  const secReflTex = proxy
    .createTexture('test-dynamic-gi-sec-refl', { format: 'rgba16float' })
    .unwrap();

  let dynamicGiGiTex: KernelGraphTextureHandle | undefined;
  if (opts.withDynamicGiGi === true) {
    dynamicGiGiTex = proxy
      .createTexture('test-dynamic-gi-tr-gi', { format: 'rgba16float' })
      .unwrap();
    allocated.targets.setExtra?.('dynamicGiTranslucencyGi', dynamicGiGiTex);
  }

  let installCount = 0;
  const extraMeta: Record<string, unknown> = {};
  if (opts.withDynamicGiSecInstaller === true) {
    extraMeta.dynamicGiSecondaryReflInstaller = () => {
      installCount += 1;
      return ok({ reflTex: secReflTex, frontDepthTex: secFrontDepthTex });
    };
  }
  if (opts.isDynamicGiReflActive !== undefined) {
    extraMeta.dynamicGiReflectionsActive = opts.isDynamicGiReflActive;
  }
  if (Object.keys(extraMeta).length > 0) {
    (
      allocated.targets as {
        extraMeta?: Readonly<Record<string, unknown>>;
      }
    ).extraMeta = extraMeta;
  }

  const midRes = addRenderPathMidAndTransparentPhase({
    builder: proxy,
    topology,
    features: [],
    excludedFeatures: [],
    allocated,
    isMsaa: false,
    compositeOnly: false,
    forwardHzb,
    forwardScreenSurface: contactMask,
    opaqueResolve: [waterBackdrop],
    deps,
  });
  expect(midRes.ok).toBe(true);
  expect(slwPassDesc).toBeDefined();

  const backdropHandle =
    slwPassDesc?.reads?.find((r) => r.name === 'water-slw-backdrop') ?? waterBackdrop;

  return {
    captured: {
      desc: slwPassDesc as KernelRasterPassDescriptor<KernelStandardPipelineFrame>,
      waterBackdrop: backdropHandle,
      contactMask,
      forwardHzb,
    },
    dynamicGiGiTex,
    secFrontDepthTex,
    secReflTex,
    secInstallCount: () => installCount,
  };
}

function executeCapturedSlwPrepare(
  desc: KernelRasterPassDescriptor<KernelStandardPipelineFrame>,
  baseSsrParamsX: number,
  baseSsrProjMetaW: number,
  baseSubsurfaceMetaW: number,
): {
  readonly boundSlots: ReadonlyMap<number, KernelGraphTextureHandle>;
  readonly patchedF32: Float32Array;
  readonly patchedU32: Uint32Array;
  readonly drawViewOffset: number;
} {
  const recorder = new FrameRecorder(1, 128, 128);
  const baseBuf = new ArrayBuffer(VIEW_UNIFORM_BYTES);
  const baseF32 = new Float32Array(baseBuf);
  const baseU32 = new Uint32Array(baseBuf);
  baseF32[0] = 1;
  baseF32[5] = 1;
  baseF32[10] = 1;
  baseF32[15] = 1;
  baseF32[SSR_PARAMS_X_F32_OFFSET] = baseSsrParamsX;
  baseF32[SSR_PROJ_META_W_F32_OFFSET] = baseSsrProjMetaW;
  baseU32[SUBSURFACE_META_W_U32_OFFSET] = baseSubsurfaceMetaW >>> 0;
  const baseAlloc = recorder.writeUniform(new Uint8Array(baseBuf));

  const boundSlots = new Map<number, KernelGraphTextureHandle>();
  let writtenUniform: { offset: number; length: number } | undefined;

  const mockRes = {
    recorder,
    beginBindingSet: () => ({
      bindTexture: () => {},
      finish: () => 77 as BindingSetId,
    }),
    bindTexture: (_b: unknown, slot: number, handle: KernelGraphTextureHandle) => {
      boundSlots.set(slot, handle);
    },
    writeUniform: (bytes: Uint8Array) => {
      const alloc = recorder.writeUniform(bytes);
      writtenUniform = alloc;
      return alloc;
    },
  };

  const frame = {
    camera: { position: [0, 2, 5] as const },
    mainCullId: 1 as CullId,
    viewUniformOffset: baseAlloc.offset,
    viewUniformLength: VIEW_UNIFORM_BYTES,
    shadowBindSet: 0 as BindingSetId,
    overrideShaderId: 0 as ShaderProgramId,
    outputColorLayer: 0,
    outputColorMipLevel: 0,
    skinnedObjectCount: 0,
  } as unknown as KernelStandardPipelineFrame;

  desc.prepare?.(frame, mockRes as never);

  let drawViewOffset = -1;
  desc.encode(
    {
      setViewport: () => {},
      setScissor: () => {},
      setStencilReference: () => {},
      drawRenderers: (cmd: { readonly viewUniformOffset: number }) => {
        drawViewOffset = cmd.viewUniformOffset;
      },
    } as never,
    frame,
  );

  expect(writtenUniform).toBeDefined();
  const off = writtenUniform?.offset ?? 0;
  const patchedBytes = recorder.uniformDataSlice.slice(off, off + VIEW_UNIFORM_BYTES);
  return {
    boundSlots,
    patchedF32: new Float32Array(patchedBytes.buffer),
    patchedU32: new Uint32Array(patchedBytes.buffer),
    drawViewOffset,
  };
}

describe('R29-05 Defect #1 — Forward SLW pre-water HZB inline-SSR & bitmask isolation', () => {
  it('disables pre-water HZB inline SSR (ssr_params.x = 0, Bit 1 cleared) and never maps hasFwdHzb to Bit 2 (4u) or Bit 3 (8u)', () => {
    const { captured } = buildForwardSlwMidPhase({
      slwDeferredQueues: [{ queue: 2550, shaderId: 901 as ShaderProgramId }],
      forwardInlineSsr: true,
    });

    // Main camera mounts ScreenSpaceReflection (ssr_params.x = 1, ssr_proj_meta.w = 1) and base meta has Bit 1 (2u) + Bit 3 (8u)
    const run = executeCapturedSlwPrepare(captured.desc, 1.0, 1.0, 2 | 8);

    expect(run.drawViewOffset).toBeGreaterThan(0);
    // 1. Inline pre-water HZB SSR is explicitly disabled on Forward SLW
    expect(run.patchedF32[SSR_PARAMS_X_F32_OFFSET]).toBe(0);
    // 2. R10ST-Fix3 seabed 2D SSAO suppression preserved
    expect(run.patchedF32[SSR_PROJ_META_W_F32_OFFSET]).toBe(0);
    // 3. Bit 1 (2u), Bit 2 (4u), Bit 3 (8u), Bit 4 (16u) are all cleared — hasFwdHzb never sets 4u or 8u
    expect(run.patchedU32[SUBSURFACE_META_W_U32_OFFSET]).toBe(0);
    // 4. Slot 2 keeps contactMask and Slot 4 keeps waterBackdrop
    expect(run.boundSlots.get(2)).toBe(captured.contactMask);
    expect(run.boundSlots.get(4)).toBe(captured.waterBackdrop);
  });

  it('protects Stage-2 Slot 4 waterBackdrop from DynamicGi secondary reflection overwrite while preserving DynamicGi Translucency GI (1u | 16u)', () => {
    const { captured, dynamicGiGiTex, secInstallCount } = buildForwardSlwMidPhase({
      slwDeferredQueues: [{ queue: 2550, shaderId: 901 as ShaderProgramId }],
      forwardInlineSsr: true,
      withDynamicGiGi: true,
      withDynamicGiSecInstaller: true,
      isDynamicGiReflActive: () => true,
    });

    // Stage-2 slwDeferredQueues mutual exclusion skips legacy queue-2550 DynamicGi secondary reflection installer
    expect(secInstallCount()).toBe(0);

    // Base view uniform carries full DynamicGi ownership bits (1 | 2 | 4 | 8 = 15) + ssr_params.x = 1
    const run = executeCapturedSlwPrepare(captured.desc, 1.0, 0.8, 1 | 2 | 4 | 8);

    expect(run.boundSlots.get(2)).toBe(captured.contactMask);
    expect(run.boundSlots.get(4)).toBe(captured.waterBackdrop);
    expect(run.boundSlots.get(5)).toBe(dynamicGiGiTex);
    // Inline SSR remains strictly disabled while DynamicGi Translucency GI (1u | 16u) and real opaque GI bit (4u) remain intact
    expect(run.patchedF32[SSR_PARAMS_X_F32_OFFSET]).toBe(0);
    expect(run.patchedU32[SUBSURFACE_META_W_U32_OFFSET]).toBe(1 | 4 | 16);
  });

  it('gates legacy queue-2550 custom SLW secondary reflections dynamically on runtime dynamicGiReflectionsActive()', () => {
    let reflActive = false;
    const { captured, secFrontDepthTex, secReflTex, secInstallCount } = buildForwardSlwMidPhase({
      slwDeferredQueues: [],
      forwardInlineSsr: false,
      withDynamicGiSecInstaller: true,
      isDynamicGiReflActive: () => reflActive,
    });

    expect(secInstallCount()).toBe(1);

    // Runtime dynamicGiReflectionsActive() === false: never bind unwritten transient pool textures, clear Bit 3 (8u)
    const inactiveRun = executeCapturedSlwPrepare(captured.desc, 1.0, 1.0, 2 | 8);
    expect(inactiveRun.boundSlots.get(2)).toBe(captured.contactMask);
    expect(inactiveRun.boundSlots.get(3)).toBe(captured.forwardHzb);
    expect(inactiveRun.boundSlots.get(4)).toBe(captured.waterBackdrop);
    expect(inactiveRun.patchedF32[SSR_PARAMS_X_F32_OFFSET]).toBe(0);
    expect(inactiveRun.patchedU32[SUBSURFACE_META_W_U32_OFFSET]).toBe(0);

    // Runtime dynamicGiReflectionsActive() === true: bind secondary frontDepth + reflTex, set Bit 3 (8u), keep Bit 4 (16u) cleared
    reflActive = true;
    const activeRun = executeCapturedSlwPrepare(captured.desc, 1.0, 1.0, 2);
    expect(activeRun.boundSlots.get(2)).toBe(captured.waterBackdrop);
    expect(activeRun.boundSlots.get(3)).toBe(secFrontDepthTex);
    expect(activeRun.boundSlots.get(4)).toBe(secReflTex);
    expect(activeRun.patchedU32[SUBSURFACE_META_W_U32_OFFSET]).toBe(8);
  });

  it('zeroes ssr_params.x in submitted Forward SLW view uniform via KernelStandardSceneRenderer when forwardInlineSsr is enabled', () => {
    let nextId = 10;
    let lastUniformBytes = new Uint8Array(0);
    const assets = {
      createTexture: () => ok(nextId++ as TextureId),
      destroyTexture: () => {},
      writeTexture: () => ok(undefined),
      createBuffer: () => ok(nextId++ as BufferId),
      destroyBuffer: () => {},
      writeBuffer: () => ok(undefined),
      createSampler: () => ok(nextId++ as SamplerId),
      destroySampler: () => {},
      registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
      destroyShaderProgram: () => {},
      createMaterial: () => ok(nextId++ as MaterialId),
      destroyMaterial: () => {},
      updateMaterialParams: () => ok(undefined),
      createMesh: () => ok(nextId++ as MeshId),
      destroyMesh: () => {},
      setSceneLtcTextures: () => {},
      setSceneShadowArrays: () => {},
      setScenePlanarReflection: () => {},
    };
    const kernel = {
      backendKind: 'webgpu',
      supportsScene4Bgl: () => true,
      supportsCompute: () => true,
      supportsStorageTexture: () => true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      beginFrame: () => ok(new FrameRecorder()),
      cull: () => ok({ cullId: 1 as CullId, visibleCount: 1 }),
      submitFrame: (rec: FrameRecorder) => {
        lastUniformBytes = rec.uniformDataSlice.slice();
        return ok({ submitId: 1 });
      },
      assets,
    } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    try {
      renderer.registerCustomShader('slw-fwd', '/* fwd */').unwrap();
      renderer.registerCustomShader('slw-def-full', '/* def full */').unwrap();
      renderer.registerCustomShader('slw-def-compact', '/* def compact */').unwrap();
      renderer
        .ensureMaterial({
          key: 'slw-stage2-opaque',
          baseColor: [0.1, 0.2, 0.3, 1.0],
          transparent: false,
          depthWrite: true,
          blendMode: 'none',
          queue: 2550,
          customShaderKey: 'slw-fwd',
          customDeferredGbufferShaderKey: 'slw-def-full',
          compactDeferredShaderKey: 'slw-def-compact',
        } as Parameters<typeof renderer.ensureMaterial>[0])
        .unwrap();
      renderer
        .ensureMesh({
          key: 'quad',
          vertices: new Float32Array(36),
          indices: new Uint32Array([0, 1, 2]),
        })
        .unwrap();

      const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const frameInput = {
        width: 128,
        height: 128,
        deferredPath: false,
        hasWaterSlw: true,
        forwardInlineSsr: { enabled: true, maxRoughness: 0.6, thickness: 0.25, maxDistance: 12 },
        camera: { position: [0, 2, 5] as const, near: 0.1, far: 100, viewProj: vp },
        lights: [],
        objects: [
          {
            entityId: 1,
            meshKey: 'quad',
            materialKey: 'slw-stage2-opaque',
            worldMatrix: vp,
          },
        ],
      };
      // Frame 1 primes forward.ssr.history; Frame 2 activates main-view inline SSR (ssr_params.x = 1)
      expect(renderer.renderFrame(frameInput).ok).toBe(true);
      const res = renderer.renderFrame(frameInput);
      expect(res.ok).toBe(true);
      expect(renderer.getExecutedPassNames()).toContain('water-slw-inner-color');

      // Main view uniform at offset 0 has ssr_params.x = 1.0; patched Forward SLW view uniform at tail has ssr_params.x = 0.0
      expect(lastUniformBytes.byteLength).toBeGreaterThanOrEqual(VIEW_UNIFORM_BYTES * 2);
      const mainViewF32 = new Float32Array(
        lastUniformBytes.buffer,
        lastUniformBytes.byteOffset,
        VIEW_UNIFORM_BYTES / 4,
      );
      expect(mainViewF32[SSR_PARAMS_X_F32_OFFSET]).toBe(1);

      // Locate the 2048-byte patched SLW view uniform slice (copies main viewProj identity and zeroes ssr_params.x & meta bits)
      let foundPatchedSlwView = false;
      for (
        let byteOff = 256;
        byteOff + VIEW_UNIFORM_BYTES <= lastUniformBytes.byteLength;
        byteOff += 256
      ) {
        const slice = lastUniformBytes.slice(byteOff, byteOff + VIEW_UNIFORM_BYTES);
        const f32 = new Float32Array(slice.buffer);
        const u32 = new Uint32Array(slice.buffer);
        if (
          f32[0] === 1 &&
          f32[5] === 1 &&
          f32[10] === 1 &&
          f32[15] === 1 &&
          f32[SSR_PARAMS_X_F32_OFFSET] === 0 &&
          f32[SSR_PROJ_META_W_F32_OFFSET] === 0 &&
          (u32[SUBSURFACE_META_W_U32_OFFSET] & (2 | 4 | 8 | 16)) === 0
        ) {
          foundPatchedSlwView = true;
          break;
        }
      }
      expect(foundPatchedSlwView).toBe(true);
    } finally {
      renderer.dispose();
    }
  });

  it('omits KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT without forwardInlineSsr and never binds unwritten front-layer textures when disabled', () => {
    for (const hasTransmission of [false, true]) {
      const inner = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      let transparentDesc: KernelRasterPassDescriptor<KernelStandardPipelineFrame> | undefined;
      const proxy = new Proxy(inner, {
        get(target, prop, receiver) {
          if (prop === 'addRasterPass') {
            return (
              name: string,
              desc: KernelRasterPassDescriptor<KernelStandardPipelineFrame>,
            ) => {
              if (name === 'standard-forward-transparent') transparentDesc = desc;
              return target.addRasterPass(name, desc);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }) as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

      const topology: KernelStandardGraphTopology = {
        supportsScene4Bgl: true,
        supportsCompute: true,
        deferredPath: true,
        hasTransparent: true,
        hasTransmission,
        forwardInlineSsr: false,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: true,
        surfaceWidth: 128,
        surfaceHeight: 128,
      };
      const allocated = allocateDesktopForwardTargets(proxy, topology, [], {}).unwrap();
      const dynamicGiHzb = proxy
        .createTexture('test-dynamic-gi-hzb', { format: 'rgba16float' })
        .unwrap();
      const frontDepth = proxy.createTexture('test-fl-depth', { format: 'r32float' }).unwrap();
      const frontRefl = proxy.createTexture('test-fl-refl', { format: 'rgba16float' }).unwrap();
      let reflOn = true;
      let frontLayerOn = false;
      allocated.targets.setExtra?.('dynamicGiHzbRaw', dynamicGiHzb);
      allocated.targets.setExtraMeta?.('dynamicGiReflectionsActive', () => reflOn);
      allocated.targets.setExtraMeta?.('dynamicGiSecondaryReflInstaller', () =>
        ok({
          reflTex: frontRefl,
          frontDepthTex: frontDepth,
          isActive: () => reflOn && frontLayerOn,
        }),
      );

      expect(
        addRenderPathMidAndTransparentPhase({
          builder: proxy,
          topology,
          features: [],
          excludedFeatures: [],
          allocated,
          isMsaa: false,
          compositeOnly: false,
        }).ok,
      ).toBe(true);
      expect(transparentDesc).toBeDefined();

      const runPrepare = () => {
        const bound = new Map<number, KernelGraphTextureHandle>();
        const mockRes = {
          beginBindingSet: () => ({
            bindTexture: () => {},
            finish: () => 55 as BindingSetId,
          }),
          bindTexture: (_b: unknown, slot: number, handle: KernelGraphTextureHandle) => {
            bound.set(slot, handle);
          },
          writeUniform: () => ({ offset: 0, length: 0 }),
        };
        const frame = {
          supportsScene4Bgl: true,
          camera: { position: [0, 2, 5] as const },
          customTransparentDraws: [],
        } as unknown as KernelStandardPipelineFrame;
        transparentDesc?.prepare?.(frame, mockRes as never);
        return bound;
      };

      // Epic default / High tier (reflectionsEnabled=true, frontLayer=false): never bind unwritten front-layer or opaque HZB.
      const flOff = runPrepare();
      expect(flOff.get(3)).toBeUndefined();
      expect(flOff.get(4)).toBeUndefined();

      // Hot-switch to GI=ON + Refl=OFF without forwardInlineSsr: never bind opaque HZB or backdrop for forced inline SSR.
      reflOn = false;
      const reflOff = runPrepare();
      expect(reflOff.get(3)).toBeUndefined();
      expect(reflOff.get(4)).toBeUndefined();

      // Cinematic / Front-Layer enabled: dynamically binds live front-layer depth + reflection textures.
      reflOn = true;
      frontLayerOn = true;
      const flOn = runPrepare();
      expect(flOn.get(3)).toBe(frontDepth);
      expect(flOn.get(4)).toBe(frontRefl);
    }

    // Verify KernelStandardSceneRenderer omits Bit 1 (KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT) on deferred DynamicGi without forwardInlineSsr.
    let nextId = 10;
    let lastUniformBytes = new Uint8Array(0);
    const assets = {
      createTexture: () => ok(nextId++ as TextureId),
      destroyTexture: () => {},
      writeTexture: () => ok(undefined),
      createBuffer: () => ok(nextId++ as BufferId),
      destroyBuffer: () => {},
      writeBuffer: () => ok(undefined),
      createSampler: () => ok(nextId++ as SamplerId),
      destroySampler: () => {},
      registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
      destroyShaderProgram: () => {},
      createMaterial: () => ok(nextId++ as MaterialId),
      destroyMaterial: () => {},
      updateMaterialParams: () => ok(undefined),
      createMesh: () => ok(nextId++ as MeshId),
      destroyMesh: () => {},
      setSceneLtcTextures: () => {},
      setSceneShadowArrays: () => {},
      setScenePlanarReflection: () => {},
    };
    const kernel = {
      backendKind: 'webgpu',
      supportsScene4Bgl: () => true,
      supportsCompute: () => true,
      supportsStorageTexture: () => true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      beginFrame: () => ok(new FrameRecorder()),
      cull: () => ok({ cullId: 1 as CullId, visibleCount: 1 }),
      submitFrame: (rec: FrameRecorder) => {
        lastUniformBytes = rec.uniformDataSlice.slice();
        return ok({ submitId: 1 });
      },
      assets,
    } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [deferredPipelinePlugin]);
    try {
      expect(
        renderer.registerFeature({
          name: 'kernel.dynamic-gi',
          stage: 'after-opaque',
          install: () => ok(undefined),
          getOpaqueIndirectOwnership: () => ({ diffuse: true, specular: true }),
        }).ok,
      ).toBe(true);
      const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      expect(
        renderer.renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          mrtGBuffer: true,
          camera: { position: [0, 2, 5] as const, near: 0.1, far: 100, viewProj: vp },
          lights: [],
          objects: [],
        }).ok,
      ).toBe(true);
      const mainViewU32 = new Uint32Array(
        lastUniformBytes.buffer,
        lastUniformBytes.byteOffset,
        VIEW_UNIFORM_BYTES / 4,
      );
      const metaW = mainViewU32[SUBSURFACE_META_W_U32_OFFSET] ?? 0;
      expect(metaW & 1).toBe(1);
      expect(metaW & 2).toBe(0);
      expect(metaW & 4).toBe(4);
      expect(metaW & 8).toBe(8);
    } finally {
      renderer.dispose();
    }
  });
});
