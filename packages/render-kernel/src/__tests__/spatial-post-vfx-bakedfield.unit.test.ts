import { describe, expect, it } from 'vitest';
import {
  CMD_BEGIN_COMPUTE_PASS,
  CMD_SET_SCISSOR,
  CMD_SET_VIEWPORT,
  COLOR_DOMAIN_LINEAR_LDR,
  FrameRecorder,
} from '../command-stream.js';
import type {
  KernelAssetApi,
  KernelBufferDesc,
  KernelOwnedAssetApi,
  KernelSamplerDesc,
  KernelShaderProgramDesc,
  KernelTextureDesc,
} from '../contract.js';
import { kernelErr, ok } from '../errors.js';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  buildBakedFieldCompositeWgsl,
  buildBakedFieldGatherWgsl,
  createBakedFieldKernelFeature,
} from '../pipeline/features/baked-field-feature.js';
import {
  createDepthOfFieldKernelFeature,
  sanitizeDofDepthRange,
} from '../pipeline/features/depth-of-field-feature.js';
import { createLightShaftsKernelFeature } from '../pipeline/features/light-shafts-feature.js';
import { createOutlineKernelFeature } from '../pipeline/features/outline-feature.js';
import { createPlanarReflectionKernelFeature } from '../pipeline/features/planar-reflection-feature.js';
import {
  createSmaaKernelFeature,
  SMAA_BLEND_PASS,
  SMAA_DEFER_BLEND_EXTRA_KEY,
  SMAA_EDGES_PASS,
  SMAA_WEIGHTS_EXTRA_KEY,
  SMAA_WEIGHTS_PASS,
} from '../pipeline/features/smaa-feature.js';
import {
  computeStereoEyeRects,
  createStereoCompositeKernelFeature,
} from '../pipeline/features/stereo-composite-feature.js';
import {
  computeSoftParticleFadeReverseZ,
  createVfxKernelFeature,
  linearizeVfxReverseZDepth,
} from '../pipeline/features/vfx-feature.js';
import type { KernelStandardPipelineFrame } from '../pipeline/types.js';

const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_VERTEX = 0x20;
const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

interface RecordedShader {
  readonly id: ShaderProgramId;
  readonly desc: KernelShaderProgramDesc;
}

interface RecordedBuffer {
  readonly id: BufferId;
  readonly desc: KernelBufferDesc;
}

interface RecordingAssetsHarness {
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  readonly shaders: RecordedShader[];
  readonly buffers: RecordedBuffer[];
  readonly destroyedShaders: ShaderProgramId[];
  readonly destroyedBuffers: BufferId[];
  readonly destroyedTextures: TextureId[];
  readonly destroyedSamplers: SamplerId[];
  readonly createdTextures: TextureId[];
  readonly createdSamplers: SamplerId[];
}

function createRecordingAssets(opts?: {
  readonly rejectMsaaDepthShader?: boolean;
  readonly rejectComputeShader?: boolean;
  readonly rejectStorageBuffer?: boolean;
}): RecordingAssetsHarness {
  let nextId = 1;
  const shaders: RecordedShader[] = [];
  const buffers: RecordedBuffer[] = [];
  const destroyedShaders: ShaderProgramId[] = [];
  const destroyedBuffers: BufferId[] = [];
  const destroyedTextures: TextureId[] = [];
  const destroyedSamplers: SamplerId[] = [];
  const createdTextures: TextureId[] = [];
  const createdSamplers: SamplerId[] = [];

  const assets = {
    registerShaderProgram(desc: KernelShaderProgramDesc) {
      if (opts?.rejectMsaaDepthShader && desc.code.includes('texture_depth_multisampled_2d')) {
        return kernelErr(
          'kernel-shader-compile-failed',
          'recordingAssets.registerShaderProgram',
          'WebGL2-compatible shader without texture_depth_multisampled_2d',
          `rejected MSAA depth shader '${desc.label ?? 'unnamed'}'`,
        );
      }
      if (opts?.rejectComputeShader && desc.computeEntryPoint !== undefined) {
        return kernelErr(
          'kernel-capability-unsupported',
          'recordingAssets.registerShaderProgram',
          'non-compute shader on WebGL2',
          `rejected compute shader '${desc.label ?? 'unnamed'}'`,
        );
      }
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, desc });
      return ok(id);
    },
    destroyShaderProgram(id: ShaderProgramId) {
      destroyedShaders.push(id);
    },
    createBuffer(desc: KernelBufferDesc) {
      if (opts?.rejectStorageBuffer && (desc.usage & GPU_BUF_STORAGE) !== 0) {
        return kernelErr(
          'kernel-capability-unsupported',
          'recordingAssets.createBuffer',
          'non-storage buffer on WebGL2',
          `rejected storage buffer '${desc.label ?? 'unnamed'}'`,
        );
      }
      const id = nextId++ as BufferId;
      buffers.push({ id, desc });
      return ok(id);
    },
    writeBuffer() {
      return ok(undefined);
    },
    destroyBuffer(id: BufferId) {
      destroyedBuffers.push(id);
    },
    createTexture(_desc: KernelTextureDesc) {
      const id = nextId++ as TextureId;
      createdTextures.push(id);
      return ok(id);
    },
    writeTexture() {
      return ok(undefined);
    },
    destroyTexture(id: TextureId) {
      destroyedTextures.push(id);
    },
    createSampler(_desc: KernelSamplerDesc) {
      const id = nextId++ as SamplerId;
      createdSamplers.push(id);
      return ok(id);
    },
    destroySampler(id: SamplerId) {
      destroyedSamplers.push(id);
    },
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;

  return {
    assets,
    shaders,
    buffers,
    destroyedShaders,
    destroyedBuffers,
    destroyedTextures,
    destroyedSamplers,
    createdTextures,
    createdSamplers,
  };
}

function makeDummyFrame(
  overrides: Partial<KernelStandardPipelineFrame> = {},
): KernelStandardPipelineFrame {
  return {
    width: 1280,
    height: 720,
    sampleCount: 1,
    supportsScene4Bgl: true,
    compositeOnly: false,
    deltaSeconds: 1 / 60,
    camera: {
      view: IDENT_MAT4,
      proj: IDENT_MAT4,
      viewProj: IDENT_MAT4,
      position: [0, 0, 5],
      near: 0.1,
      far: 1000,
    },
    ...overrides,
  } as unknown as KernelStandardPipelineFrame;
}

function seedBaseTargets(
  builder: KernelRenderGraphBuilder<KernelStandardPipelineFrame>,
  opts: {
    readonly colorFormat?: GPUTextureFormat;
    readonly depthFormat?: GPUTextureFormat;
    readonly depthSampleCount?: 1 | 4;
    readonly withResolvedDepth?: boolean;
    readonly sceneExtent?: { readonly width: number; readonly height: number };
    readonly sceneScale?: number;
    readonly hdrFormat?: GPUTextureFormat;
    readonly extras?: Readonly<Record<string, KernelGraphTextureHandle>>;
  } = {},
): MutableKernelPipelineTargets & { hdrFormat?: GPUTextureFormat } {
  const colorFmt = opts.colorFormat ?? 'rgba16float';
  const depthFmt = opts.depthFormat ?? 'depth32float';
  const sizeDesc =
    opts.sceneExtent !== undefined
      ? { width: opts.sceneExtent.width, height: opts.sceneExtent.height }
      : opts.sceneScale !== undefined
        ? { scale: opts.sceneScale }
        : {};
  const sceneColor = builder
    .createTexture('scene-color', { format: colorFmt, ...sizeDesc })
    .unwrap();
  const sceneDepth = builder
    .createTexture('scene-depth', {
      format: depthFmt,
      sampleCount: opts.depthSampleCount ?? 1,
      ...sizeDesc,
    })
    .unwrap();
  const outputTarget = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
  builder
    .addRasterPass('seed-scene', {
      colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
      depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
      encode() {},
    })
    .unwrap();

  let resolvedDepth: KernelGraphTextureHandle | undefined;
  if (opts.withResolvedDepth) {
    resolvedDepth = builder
      .createTexture('resolved-depth', { format: 'depth32float', sampleCount: 1, ...sizeDesc })
      .unwrap();
    builder
      .addRasterPass('seed-resolved-depth', {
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
  }

  const targets = createPipelineTargets({
    sceneColor,
    sceneDepth,
    ...(resolvedDepth === undefined ? {} : { resolvedDepth }),
    ...(opts.sceneExtent === undefined ? {} : { sceneExtent: opts.sceneExtent }),
    ...(opts.sceneScale === undefined ? {} : { sceneScale: opts.sceneScale }),
    ...(opts.extras === undefined ? {} : { extras: opts.extras }),
    outputTarget,
  }) as MutableKernelPipelineTargets & { hdrFormat?: GPUTextureFormat };
  if (opts.hdrFormat !== undefined) {
    targets.hdrFormat = opts.hdrFormat;
  }
  return targets;
}

function decodeRecordedRectsAndCompute(words: Uint32Array): {
  readonly viewports: readonly (readonly [number, number, number, number])[];
  readonly scissors: readonly (readonly [number, number, number, number])[];
  readonly computePasses: number;
} {
  const viewports: [number, number, number, number][] = [];
  const scissors: [number, number, number, number][] = [];
  let computePasses = 0;
  const f32Scratch = new Float32Array(1);
  const u32Scratch = new Uint32Array(f32Scratch.buffer);
  const bitsToF32 = (bits: number): number => {
    u32Scratch[0] = bits >>> 0;
    return f32Scratch[0] ?? 0;
  };
  let i = 0;
  while (i < words.length) {
    const header = words[i] ?? 0;
    const op = header & 0xffff;
    const len = (header >>> 16) & 0xffff;
    if (len <= 0) break;
    if (op === CMD_SET_VIEWPORT && i + 4 < words.length) {
      viewports.push([
        bitsToF32(words[i + 1] ?? 0),
        bitsToF32(words[i + 2] ?? 0),
        bitsToF32(words[i + 3] ?? 0),
        bitsToF32(words[i + 4] ?? 0),
      ]);
    } else if (op === CMD_SET_SCISSOR && i + 4 < words.length) {
      scissors.push([words[i + 1] ?? 0, words[i + 2] ?? 0, words[i + 3] ?? 0, words[i + 4] ?? 0]);
    } else if (op === CMD_BEGIN_COMPUTE_PASS) {
      computePasses += 1;
    }
    i += len;
  }
  return { viewports, scissors, computePasses };
}

function makeStubFeature(
  name: string,
  stage: KernelRenderFeature<KernelStandardPipelineFrame>['stage'],
  passName: string,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name,
    stage,
    install(builder, targets) {
      const dst = targets.currentColor ?? targets.sceneColor;
      return builder.addRasterPass(passName, {
        colorAttachments: [{ target: dst, loadOp: 'load', storeOp: 'store' }],
        encode() {},
      });
    },
  };
}

describe('Stream C4: Depth of Field', () => {
  it('uses rg16float CoC, fused single compute pass dof-tiles, and explicit internal half-res extent under DRS', () => {
    const rec = createRecordingAssets({ rejectMsaaDepthShader: true });
    const dof = createDepthOfFieldKernelFeature(rec.assets, {
      supportsCompute: true,
      rg16floatRenderable: true,
      blurSide: 'both',
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, {
        depthSampleCount: 4,
        withResolvedDepth: true,
        sceneExtent: { width: 641, height: 361 },
      });
      dof.feature.install(builder, targets).unwrap();
      const compiled = builder.compile({ surfaceSize: { width: 1282, height: 722 } }).unwrap();
      const info = compiled.inspect();

      // Fused single compute pass `dof-tiles` (not separate tile-radius + tile-influence).
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toContain('dof-coc');
      expect(passNames).toContain('dof-tiles');
      expect(passNames).not.toContain('dof-tile-radius');
      expect(passNames).not.toContain('dof-tile-influence');
      expect(info.passes.filter((p) => p.kind === 'compute').map((p) => p.name)).toEqual([
        'dof-tiles',
      ]);

      // CoC uses rg16float (4 B/px); compute tiles use rgba8unorm; prefilter/gather use ceil(internal/2).
      const cocTex = info.resources.find((r) => r.name === 'dof-coc-tex');
      expect(cocTex).toMatchObject({ format: 'rg16float', width: 641, height: 361 });

      const tileRad = info.resources.find((r) => r.name === 'dof-tile-radius-tex');
      expect(tileRad).toMatchObject({
        format: 'rgba8unorm',
        width: Math.ceil(641 / 16),
        height: Math.ceil(361 / 16),
      });

      const nearPre = info.resources.find((r) => r.name === 'dof-prefilter-near-color');
      const farGather = info.resources.find((r) => r.name === 'dof-gather-far-tex');
      expect(nearPre).toMatchObject({ width: 321, height: 181, format: 'rgba16float' });
      expect(farGather).toMatchObject({ width: 321, height: 181, format: 'rgba16float' });

      // Resolved 1x depth on 4x MSAA scene must NEVER compile texture_depth_multisampled_2d.
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
    } finally {
      dof.dispose();
    }
  });

  it('degrades cleanly on WebGL2 (supportsCompute: false, rg16floatRenderable: false, supportsMsaaDepth: false)', () => {
    const rec = createRecordingAssets({
      rejectMsaaDepthShader: true,
      rejectComputeShader: true,
      rejectStorageBuffer: true,
    });
    const dof = createDepthOfFieldKernelFeature(rec.assets, {
      supportsCompute: false,
      supportsMsaaDepth: false,
      rg16floatRenderable: false,
      isMsaaDepth: true,
      outputWidth: 320,
      outputHeight: 180,
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, {
        depthSampleCount: 1,
        hdrFormat: 'rgba16float',
      });
      dof.feature.install(builder, targets).unwrap();
      const compiled = builder.compile({ surfaceSize: { width: 320, height: 180 } }).unwrap();
      const info = compiled.inspect();

      expect(info.passes.some((p) => p.kind === 'compute')).toBe(false);
      expect(info.passes.map((p) => p.name)).toContain('dof-tile-radius');
      expect(info.passes.map((p) => p.name)).toContain('dof-tile-influence');
      expect(info.resources.find((r) => r.name === 'dof-coc-tex')?.format).toBe('rgba16float');
      expect(info.resources.find((r) => r.name === 'dof-tile-radius-tex')?.format).toBe('rg8unorm');
      expect(info.resources.find((r) => r.name === 'dof-tile-influence-tex')?.format).toBe(
        'rg8unorm',
      );
      expect(rec.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
      expect(rec.buffers.some((b) => (b.desc.usage & GPU_BUF_STORAGE) !== 0)).toBe(false);
    } finally {
      dof.dispose();
    }
  });

  it('sanitizes infinite Reverse-Z depth ranges so WGSL linearDepth never returns 0', () => {
    for (const [near, far] of [
      [0.1, Number.POSITIVE_INFINITY],
      [0.1, 0],
      [0.1, 0.05],
      [0.1, 1e38],
    ] as const) {
      const [sn, sf] = sanitizeDofDepthRange(near, far);
      expect(Number.isFinite(sn)).toBe(true);
      expect(Number.isFinite(sf)).toBe(true);
      expect(sn).toBeGreaterThan(0);
      expect(sf).toBeGreaterThan(sn);
      expect(Math.fround(sn / sf)).toBeGreaterThan(0);
    }
    const [fn, ff] = sanitizeDofDepthRange(0.25, 500);
    expect(fn).toBe(0.25);
    expect(ff).toBe(500);
  });

  it('never allocates dof-coc or prefilter/gather intermediates as rg11b10ufloat (reserves effectiveHdrFormat for composite-out)', () => {
    const rec = createRecordingAssets();
    const dof = createDepthOfFieldKernelFeature(rec.assets, {
      hdrFormat: 'rg11b10ufloat',
      supportsCompute: true,
      rg16floatRenderable: true,
      rgba16floatRenderable: true,
      blurSide: 'both',
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, {
        colorFormat: 'rg11b10ufloat',
        hdrFormat: 'rg11b10ufloat',
      });
      dof.feature.install(builder, targets).unwrap();
      const info = builder
        .compile({ surfaceSize: { width: 128, height: 128 } })
        .unwrap()
        .inspect();
      expect(info.resources.find((r) => r.name === 'dof-coc-tex')?.format).toBe('rg16float');
      expect(info.resources.find((r) => r.name === 'dof-prefilter-near-color')?.format).toBe(
        'rgba16float',
      );
      expect(info.resources.find((r) => r.name === 'dof-gather-far-tex')?.format).toBe(
        'rgba16float',
      );
      expect(info.resources.find((r) => r.name === 'dof-composite-out')?.format).toBe(
        'rg11b10ufloat',
      );
      expect(dof.feature.samplesSceneColorOnly).toBe(true);
    } finally {
      dof.dispose();
    }
  });
});

describe('Stream C4: SMAA linear-LDR seam handoff', () => {
  it('publishes targets.extras["smaa-weights"] and defers smaa-blend when standard-output-v2 owns encode', () => {
    const rec = createRecordingAssets();
    const smaa = createSmaaKernelFeature(rec.assets, {
      outputFormat: 'rgba8unorm',
      linearLdrFormat: 'rgba16float',
      deferBlendToStandardOutput: true,
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder);
      const linearLdr = builder
        .createTexture('standard-ldr-linear', {
          format: 'rgba16float',
          colorDomain: COLOR_DOMAIN_LINEAR_LDR,
        })
        .unwrap();
      builder
        .addRasterPass('standard-grade', {
          reads: [targets.sceneColor],
          colorAttachments: [{ target: linearLdr, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        })
        .unwrap();
      targets.setCurrentColor(linearLdr);
      targets.setExtra('standard-ldr-linear', linearLdr);
      targets.setExtra('smaa-edge-source', targets.sceneColor);

      smaa.feature.install(builder, targets).unwrap();
      const weights = targets.extras[SMAA_WEIGHTS_EXTRA_KEY];
      expect(weights).toBeDefined();
      expect(weights?.format).toBe('rgba8unorm');
      // Leaves currentColor on linear-LDR seam so standard-graph emits fs_smaa_encode.
      expect(targets.currentColor.id).toBe(linearLdr.id);

      const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
      const passNames = compiled.inspect().passes.map((p) => p.name);
      expect(passNames).toContain(SMAA_EDGES_PASS);
      expect(passNames).toContain(SMAA_WEIGHTS_PASS);
      expect(passNames).not.toContain(SMAA_BLEND_PASS);
      expect(rec.shaders.some((s) => s.desc.fragmentEntryPoint === 'fs_smaa_encode')).toBe(false);
    } finally {
      smaa.dispose();
    }
    // Zero GPU resource leaks on dispose (textures + sampler + shaders all destroyed).
    expect(rec.destroyedTextures.length).toBe(rec.createdTextures.length);
    expect(rec.destroyedSamplers.length).toBe(rec.createdSamplers.length);
    expect(rec.destroyedShaders.length).toBe(rec.shaders.length);
  });

  it('honors dynamic targets.extras["smaa-defer-blend"] and preserves standalone blend fallback', () => {
    const rec = createRecordingAssets();
    const smaa = createSmaaKernelFeature(rec.assets, { outputFormat: 'rgba8unorm' }).unwrap();
    try {
      // Dynamic defer via extras key
      const b1 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const t1 = seedBaseTargets(b1);
      t1.setExtra(SMAA_DEFER_BLEND_EXTRA_KEY, t1.sceneColor);
      smaa.feature.install(b1, t1).unwrap();
      expect(t1.extras[SMAA_WEIGHTS_EXTRA_KEY]).toBeDefined();
      const p1 = b1
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect().passes;
      expect(p1.map((p) => p.name)).not.toContain(SMAA_BLEND_PASS);

      // Standalone fallback still publishes smaa-weights AND runs smaa-blend
      const b2 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const t2 = seedBaseTargets(b2);
      smaa.feature.install(b2, t2).unwrap();
      expect(t2.extras[SMAA_WEIGHTS_EXTRA_KEY]).toBeDefined();
      const p2 = b2
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect().passes;
      expect(p2.map((p) => p.name)).toContain(SMAA_BLEND_PASS);
    } finally {
      smaa.dispose();
    }
  });
});

describe('Stream C4: Outline lazy MSAA, HDR format, and linear-LDR seam', () => {
  const sampleDraw = {
    vertexBuf: 1 as BufferId,
    vertexCount: 3,
    indexBuf: undefined,
    indexCount: 0,
    isUint32: false,
    model: IDENT_MAT4,
    alpha: 1,
    alphaCutoff: 0,
    baseColorTex: undefined,
  };

  it('never compiles texture_depth_multisampled_2d on WebGL2 or resolved 4x MSAA for both modes', () => {
    const rec = createRecordingAssets({ rejectMsaaDepthShader: true });
    const outline = createOutlineKernelFeature(rec.assets, {
      supportsMsaaDepth: false,
      rgba16floatRenderable: false,
    }).unwrap();
    try {
      // Zero MSAA shaders at init.
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );

      // Standard selection outline on linear-LDR seam with resolved 4x MSAA depth.
      outline.update({
        distanceField: false,
        firstStep: 0,
        paramsBytes: new Uint8Array(32),
        draws: [sampleDraw],
      });
      const bStd = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const tStd = seedBaseTargets(bStd, {
        colorFormat: 'rgba8unorm',
        depthSampleCount: 4,
        withResolvedDepth: true,
        hdrFormat: 'rgba8unorm',
      });
      outline.feature.install(bStd, tStd).unwrap();
      const stdInfo = bStd
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      expect(stdInfo.resources.find((r) => r.name === 'outline-color')?.format).toBe('rgba8unorm');

      // Distance outline pre-grade HDR pass respecting targets.hdrFormat.
      outline.update({
        distanceField: true,
        firstStep: 2,
        paramsBytes: new Uint8Array(672),
        draws: [sampleDraw],
      });
      const bDist = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const tDist = seedBaseTargets(bDist, {
        colorFormat: 'rgba8unorm',
        depthSampleCount: 4,
        withResolvedDepth: true,
        hdrFormat: 'rgba8unorm',
      });
      outline.feature.install(bDist, tDist).unwrap();
      const distInfo = bDist
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      expect(distInfo.resources.find((r) => r.name === 'outline-distance-color')?.format).toBe(
        'rgba8unorm',
      );
      expect(outline.feature.stage).toBe('after-motion-blur');
      expect(outline.feature.after).toContain('kernel.camera-post-effects');
      expect(outline.feature.after).toContain('kernel.auto-exposure');
      expect(outline.feature.before).not.toContain('kernel.camera-post-effects');
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
    } finally {
      outline.dispose();
    }
    expect(rec.destroyedShaders.length).toBe(rec.shaders.length);
  });

  it('lazily compiles MSAA depth shaders only when actual depth target is 4x MSAA without resolvedDepth', () => {
    const rec = createRecordingAssets();
    const outline = createOutlineKernelFeature(rec.assets, { supportsMsaaDepth: true }).unwrap();
    try {
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
      outline.update({
        distanceField: true,
        firstStep: 1,
        paramsBytes: new Uint8Array(672),
        draws: [sampleDraw],
      });
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const msaaColor = builder
        .createTexture('msaa-color', { format: 'rgba16float', sampleCount: 4 })
        .unwrap();
      const targets = seedBaseTargets(builder, {
        depthSampleCount: 4,
        withResolvedDepth: false,
        extras: { msaaColor },
      });
      outline.feature.install(builder, targets).unwrap();
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        true,
      );
    } finally {
      outline.dispose();
    }
  });
});

describe('Stream C4: Light Shafts lazy MSAA, internal half-res scaling, and HDR format', () => {
  it('sizes half-res from internal extent under DRS, respects targets.hdrFormat, and ignores frame.sampleCount on 1x depth', () => {
    const rec = createRecordingAssets({ rejectMsaaDepthShader: true });
    const shafts = createLightShaftsKernelFeature(rec.assets, {
      supportsMsaaDepth: true,
      enabled: true,
    }).unwrap();
    try {
      // Zero MSAA shaders on construction.
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, {
        colorFormat: 'rgba8unorm',
        depthSampleCount: 1,
        sceneExtent: { width: 641, height: 361 },
        hdrFormat: 'rgba8unorm',
      });
      shafts.feature.install(builder, targets).unwrap();
      const compiled = builder.compile({ surfaceSize: { width: 1280, height: 720 } }).unwrap();
      const info = compiled.inspect();

      // Explicit ceil(internalW/2) x ceil(internalH/2) = 321 x 181, NOT output 640 x 360.
      for (const texName of [
        'standard-light-shafts-mask.tex',
        'standard-light-shafts-fine.tex',
        'standard-light-shafts-blur.tex',
      ]) {
        expect(info.resources.find((r) => r.name === texName)).toMatchObject({
          width: 321,
          height: 181,
          format: 'rgba8unorm',
        });
      }
      expect(info.resources.find((r) => r.name === 'standard-light-shafts.output')).toMatchObject({
        width: 641,
        height: 361,
        format: 'rgba8unorm',
      });

      // Recording with frame.sampleCount === 4 on 1x depth must NOT compile MSAA shader.
      const recorder = new FrameRecorder();
      compiled.record(recorder, makeDummyFrame({ sampleCount: 4, supportsScene4Bgl: true }));
      expect(rec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
    } finally {
      shafts.dispose();
    }
    expect(rec.destroyedShaders.length).toBe(rec.shaders.length);
  });

  it('scales half-res relative to targets.sceneScale when sceneExtent is absent', () => {
    const rec = createRecordingAssets({ rejectMsaaDepthShader: true });
    const shafts = createLightShaftsKernelFeature(rec.assets, { enabled: true }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, { sceneScale: 0.5 });
      shafts.feature.install(builder, targets).unwrap();
      const info = builder
        .compile({ surfaceSize: { width: 1280, height: 720 } })
        .unwrap()
        .inspect();
      expect(info.resources.find((r) => r.name === 'standard-light-shafts-mask.tex')).toMatchObject(
        { width: 320, height: 180 },
      );
      expect(info.resources.find((r) => r.name === 'standard-light-shafts.output')).toMatchObject({
        width: 640,
        height: 360,
      });
    } finally {
      shafts.dispose();
    }
  });
});

describe('Stream C4: Stereo Composite dispose, odd-width split, and second-eye loadOp', () => {
  it('computes exact integer viewport+scissor splits on odd dimensions and preserves first eye via loadOp load', () => {
    expect(computeStereoEyeRects(101, 75, 0)).toEqual({
      first: { x: 0, y: 0, width: 50, height: 75 },
      second: { x: 50, y: 0, width: 51, height: 75 },
    });
    expect(computeStereoEyeRects(101, 75, 1)).toEqual({
      first: { x: 0, y: 0, width: 101, height: 37 },
      second: { x: 0, y: 37, width: 101, height: 38 },
    });

    const rec = createRecordingAssets();
    const stereo = createStereoCompositeKernelFeature(rec.assets, {
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      stereo.setParams({
        active: true,
        leftEyeTextureId: 99 as TextureId,
        layout: 0,
        swapEyes: false,
      });
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder);
      stereo.feature.install(builder, targets).unwrap();
      const compiled = builder.compile({ surfaceSize: { width: 101, height: 75 } }).unwrap();
      const info = compiled.inspect();

      const firstPass = info.passes.find((p) => p.name === 'kernel.stereo-composite.composite');
      const secondPass = info.passes.find((p) => p.name === 'kernel.stereo-composite.second-eye');
      expect(firstPass?.colorAttachments?.[0]?.loadOp).toBe('clear');
      expect(secondPass?.colorAttachments?.[0]?.loadOp).toBe('load');

      const recorder = new FrameRecorder();
      compiled.record(recorder, makeDummyFrame({ width: 101, height: 75 }));
      expect(recorder.commandWordLength).toBeGreaterThan(0);
      const decoded = decodeRecordedRectsAndCompute(recorder.commandSlice);
      expect(decoded.viewports).toEqual([
        [0, 0, 50, 75],
        [50, 0, 51, 75],
      ]);
      expect(decoded.scissors).toEqual([
        [0, 0, 50, 75],
        [50, 0, 51, 75],
      ]);
    } finally {
      stereo.dispose();
      // Idempotent double-dispose must not double-destroy.
      stereo.dispose();
    }
    expect(rec.destroyedShaders.length).toBe(2);
    expect(rec.destroyedSamplers.length).toBe(1);
  });
});

describe('Stream C4: VFX capability gate, depthFormat/sampleCount matching, and Reverse-Z', () => {
  it('never compiles cs_main or allocates GPU_BUF_STORAGE when supportsCompute is false', () => {
    const rec = createRecordingAssets({
      rejectComputeShader: true,
      rejectStorageBuffer: true,
    });
    const vfx = createVfxKernelFeature(rec.assets, {
      maxParticles: 32,
      supportsCompute: false,
      cpuFallback: true,
    }).unwrap();
    try {
      expect(vfx.simulationMode).toBe('cpu-vertex');
      expect(vfx.unsupportedDiagnostic).toBeUndefined();
      expect(rec.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
      expect(rec.buffers.some((b) => (b.desc.usage & GPU_BUF_STORAGE) !== 0)).toBe(false);
      expect(rec.buffers.some((b) => (b.desc.usage & GPU_BUF_VERTEX) !== 0)).toBe(true);

      vfx.spawn({ position: [0, 1, 0], velocity: [0, 2, 0], lifetime: 1.0, size: 0.5 });

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder, {
        depthFormat: 'depth32float-stencil8',
        depthSampleCount: 1,
      });
      vfx.feature.install(builder, targets).unwrap();
      const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
      const info = compiled.inspect();

      expect(info.passes.some((p) => p.kind === 'compute')).toBe(false);
      const renderPass = info.passes.find((p) => p.name === 'kernel.vfx.render-pass');
      expect(renderPass?.depthAttachment?.readOnly).toBe(true);
      expect(renderPass?.depthAttachment?.stencilReadOnly).toBe(true);

      const renderShader = rec.shaders.find((s) => s.desc.vertexEntryPoint === 'vs_main');
      expect(renderShader?.desc.depthStencil?.format).toBe('depth32float-stencil8');
      expect(renderShader?.desc.sampleCount).toBe(1);
      expect(renderShader?.desc.code).not.toContain('var<storage');

      const recorder = new FrameRecorder();
      compiled.record(recorder, makeDummyFrame({ width: 64, height: 64 }));
      expect(recorder.commandWordLength).toBeGreaterThan(0);
      expect(decodeRecordedRectsAndCompute(recorder.commandSlice).computePasses).toBe(0);
    } finally {
      vfx.dispose();
    }
    expect(rec.destroyedShaders.length).toBe(rec.shaders.length);
    expect(rec.destroyedBuffers.length).toBe(rec.buffers.length);
  });

  it('reports structured unsupported diagnostic and allocates zero GPU resources when cpuFallback is false', () => {
    const rec = createRecordingAssets({
      rejectComputeShader: true,
      rejectStorageBuffer: true,
    });
    const vfx = createVfxKernelFeature(rec.assets, {
      supportsCompute: false,
      cpuFallback: false,
    }).unwrap();
    try {
      expect(vfx.simulationMode).toBe('unsupported');
      expect(vfx.unsupportedDiagnostic?.code).toBe('kernel-capability-unsupported');
      expect(rec.buffers).toHaveLength(0);
      expect(rec.shaders).toHaveLength(0);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder);
      vfx.feature.install(builder, targets).unwrap();
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      expect(info.passes.some((p) => p.name.startsWith('kernel.vfx'))).toBe(false);
    } finally {
      vfx.dispose();
    }
  });

  it('matches 4x MSAA sampleCount and verifies infinite Reverse-Z soft-particle depth safety', () => {
    const rec = createRecordingAssets();
    const vfx = createVfxKernelFeature(rec.assets, {
      maxParticles: 16,
      supportsCompute: true,
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const msaaColor = builder
        .createTexture('msaa-color', { format: 'rgba16float', sampleCount: 4 })
        .unwrap();
      const msaaDepth = builder
        .createTexture('msaa-depth', { format: 'depth32float-stencil8', sampleCount: 4 })
        .unwrap();
      const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
      builder
        .addRasterPass('seed-msaa', {
          colorAttachments: [{ target: msaaColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: msaaDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const targets = createPipelineTargets({
        sceneColor: msaaColor,
        sceneDepth: msaaDepth,
        outputTarget: output,
        extras: { msaaColor },
      });
      vfx.feature.install(builder, targets).unwrap();
      const renderShader = rec.shaders.find((s) => s.desc.vertexEntryPoint === 'vs_main');
      expect(renderShader?.desc.sampleCount).toBe(4);
      expect(renderShader?.desc.depthStencil?.format).toBe('depth32float-stencil8');
    } finally {
      vfx.dispose();
    }

    // Infinite Reverse-Z safety checks
    expect(linearizeVfxReverseZDepth(0, 0.1, Number.POSITIVE_INFINITY)).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(linearizeVfxReverseZDepth(0.1, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(1.0, 5);
    expect(linearizeVfxReverseZDepth(1.0, 0.1, 100)).toBeCloseTo(0.1, 5);
    expect(computeSoftParticleFadeReverseZ(0.5, 0.0, 0.5)).toBe(1);
    expect(computeSoftParticleFadeReverseZ(0.25, 0.5, 0.0)).toBe(0);
    expect(computeSoftParticleFadeReverseZ(0.75, 0.5, 0.5)).toBeCloseTo(0.5, 5);
  });

  it('never attaches a 4x MSAA depth texture to a 1x color target when resolvedDepth is absent', () => {
    const rec = createRecordingAssets();
    const vfx = createVfxKernelFeature(rec.assets, {
      maxParticles: 16,
      supportsCompute: true,
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const msaaColor = builder
        .createTexture('msaa-color', { format: 'rgba16float', sampleCount: 4 })
        .unwrap();
      const targets = seedBaseTargets(builder, {
        colorFormat: 'rgba16float',
        depthSampleCount: 4,
        withResolvedDepth: false,
        extras: { msaaColor },
      });
      vfx.feature.install(builder, targets).unwrap();
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      const renderPass = info.passes.find((p) => p.name === 'kernel.vfx.render-pass');
      expect(renderPass?.depthAttachment).toBeUndefined();
      const renderShader = rec.shaders.find((s) => s.desc.vertexEntryPoint === 'vs_main');
      expect(renderShader?.desc.sampleCount).toBe(1);
      expect(renderShader?.desc.depthStencil).toBeUndefined();
    } finally {
      vfx.dispose();
    }
  });
});

describe('Planar Reflection Compact r32uint GBuffer Overlay Fallback (R4-P0-6)', () => {
  it('selects compact r32uint GBuffer decoding when deferredGbufNormalPacked is r32uint', () => {
    const rec = createRecordingAssets();
    const planar = createPlanarReflectionKernelFeature(rec.assets, {
      inlineBinding: false,
      hdrFormat: 'rgba16float',
    }).unwrap();
    try {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const gbufA = builder.createTexture('gbuffer-a', { format: 'r32uint' }).unwrap();
      const gbufB = builder.createTexture('gbuffer-b', { format: 'r32uint' }).unwrap();
      const gbufC = builder.createTexture('gbuffer-c', { format: 'r32uint' }).unwrap();
      builder
        .addRasterPass('seed-gbuffer', {
          colorAttachments: [
            { target: gbufA, loadOp: 'clear', storeOp: 'store' },
            { target: gbufB, loadOp: 'clear', storeOp: 'store' },
            { target: gbufC, loadOp: 'clear', storeOp: 'store' },
          ],
          encode() {},
        })
        .unwrap();
      const targets = seedBaseTargets(builder, {
        extras: {
          deferredGbufNormalPacked: gbufA,
          deferredGbufSpecular: gbufB,
          deferredGbufAlbedo: gbufC,
        },
      });
      planar.feature.install(builder, targets).unwrap();
      const shader = rec.shaders.find((s) => s.desc.label?.includes('packed-compact'));
      expect(shader).toBeDefined();
      expect(shader?.desc.code).toContain('compactGBufferLit(gb_b)');
      expect(shader?.desc.code).toContain('decodeCompactBaseColor(unpack4x8unorm(gb_c).rgb)');
      expect(shader?.desc.code).not.toContain('if (!standardGBufferValid(packed_n))');
    } finally {
      planar.dispose();
    }
  });
});

describe('Stream C4: BakedField capability gate, compact r32uint GBuffer, and stage ordering', () => {
  const sampleVolume = {
    guid: 'vol-1',
    digest: 'digest-1',
    origin: [0, 0, 0] as const,
    spacing: 1,
    dimensions: [2, 2, 2] as const,
    probeCount: 8,
    irradianceBlocks: new Float32Array(8 * 144 * 4),
    moments: new Float32Array(8 * 64 * 2),
    meta: new Uint32Array(8 * 4),
  };

  it('skips all compute shaders and storage buffers cleanly when supportsCompute is false', () => {
    const rec = createRecordingAssets({
      rejectComputeShader: true,
      rejectStorageBuffer: true,
    });
    const baked = createBakedFieldKernelFeature(rec.assets, { supportsCompute: false }).unwrap();
    try {
      expect(baked.supportsCompute).toBe(false);
      expect(baked.isSupported()).toBe(false);
      const volRes = baked.setVolume(sampleVolume);
      expect(volRes.ok).toBe(true);
      if (volRes.ok) expect(volRes.value.bytes).toBe(0);
      baked.setEnabled(true);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const targets = seedBaseTargets(builder);
      baked.feature.install(builder, targets).unwrap();
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();

      expect(rec.buffers).toHaveLength(0);
      expect(rec.shaders).toHaveLength(0);
      expect(info.passes.some((p) => p.name.startsWith('baked-field.'))).toBe(false);
    } finally {
      baked.dispose();
    }
  });

  it('auto-selects Wave A compact r32uint GBuffer normal/roughness decoding and schedules BEFORE SSS and tsr-opaque', () => {
    const rec = createRecordingAssets();
    const baked = createBakedFieldKernelFeature(rec.assets, { supportsCompute: true }).unwrap();
    try {
      expect(baked.feature.after).not.toContain('kernel.subsurface-scatter');
      expect(baked.feature.before).toContain('kernel.subsurface-scatter');
      expect(baked.feature.before).toContain('kernel.tsr-opaque');

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const gbufA = builder.createTexture('gbuffer-a', { format: 'r32uint' }).unwrap();
      const gbufB = builder.createTexture('gbuffer-b', { format: 'r32uint' }).unwrap();
      const gbufC = builder.createTexture('gbuffer-c', { format: 'r32uint' }).unwrap();
      builder
        .addRasterPass('seed-gbuffer', {
          colorAttachments: [
            { target: gbufA, loadOp: 'clear', storeOp: 'store' },
            { target: gbufB, loadOp: 'clear', storeOp: 'store' },
            { target: gbufC, loadOp: 'clear', storeOp: 'store' },
          ],
          encode() {},
        })
        .unwrap();

      const targets = seedBaseTargets(builder, {
        extras: {
          deferredGbufNormalPacked: gbufA,
          deferredGbufSpecular: gbufB,
          deferredGbufAlbedo: gbufC,
        },
      });

      const sssStub = makeStubFeature('kernel.subsurface-scatter', 'after-opaque', 'sss-compose');
      const tsrOpaqueStub = makeStubFeature('kernel.tsr-opaque', 'after-opaque', 'tsr-opaque-pass');

      // Intentionally register SSS and TSR-opaque before BakedField to verify `before` ordering wins!
      builder
        .installFeatures('after-opaque', [sssStub, tsrOpaqueStub, baked.feature], targets)
        .unwrap();

      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      const passNames = info.passes.map((p) => p.name);
      const idxBakedComp = passNames.indexOf('baked-field.composite');
      const idxSss = passNames.indexOf('sss-compose');
      const idxTsrOpaque = passNames.indexOf('tsr-opaque-pass');
      expect(idxBakedComp).toBeGreaterThan(-1);
      expect(idxBakedComp).toBeLessThan(idxSss);
      expect(idxBakedComp).toBeLessThan(idxTsrOpaque);

      // Verify compact r32uint shader selection and WGSL decoding (no standardGBufferValid bit check).
      const gatherShader = rec.shaders.find((s) => s.desc.computeEntryPoint === 'gatherBakedField');
      const compShader = rec.shaders.find(
        (s) => s.desc.fragmentEntryPoint === 'fs_ray_diffuse_reconstructed_replace',
      );
      expect(gatherShader?.desc.label).toContain('packed-compact');
      expect(gatherShader?.desc.code).toContain(
        'decodeStandardGBufferNormal(vec2<u32>(gbA_pixel, 0u))',
      );
      expect(compShader?.desc.label).toContain('packed-compact');
      expect(compShader?.desc.code).toContain('compactGBufferLit(gbB)');
      expect(compShader?.desc.code).toContain('decodeCompactBaseColor(c.rgb)');

      // Sanity check exported WGSL builders for full vs compact distinction.
      expect(buildBakedFieldGatherWgsl('packed-full')).toContain('standardGBufferValid');
      expect(buildBakedFieldGatherWgsl('packed-compact')).not.toContain(
        'standardGBufferValid(packedN',
      );
      expect(buildBakedFieldCompositeWgsl('packed-compact')).toContain('compactGBufferLit');
    } finally {
      baked.dispose();
    }
    expect(rec.destroyedShaders.length).toBe(rec.shaders.length);
  });
});
