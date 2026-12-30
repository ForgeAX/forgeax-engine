import {
  addLocalExposurePasses,
  LocalExposureResources,
  localExposureActive,
  localExposureRoute,
} from '@forgeax/engine-shader/feature-auto-exposure';
import {
  addMotionBlurPass,
  linearizeMotionBlurReverseZ,
  MotionBlurResources,
  packMotionBlurUniform,
} from '@forgeax/engine-shader/feature-scene-velocity';
import type {
  KernelStandardCameraInput,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  EMPTY_MOTION_BLUR_HANDLES,
  type KernelStandardGraphTopology,
  MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32,
  MOTION_BLUR_UBO_FLOATS,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import {
  BINDING_KIND_BUFFER,
  CMD_BEGIN_COMPUTE_PASS,
  CMD_COPY_TEXTURE,
  CMD_DEF_BINDING_SET,
  CMD_DISPATCH,
  CMD_END_COMPUTE_PASS,
  COPY_TEX_TO_BUFFER_FLAG,
  FrameRecorder,
} from '../command-stream.js';
import type {
  KernelBufferDesc,
  KernelOwnedAssetApi,
  KernelShaderProgramDesc,
} from '../contract.js';
import { kernelErr, ok } from '../errors.js';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import { buildCameraBasePostInput } from '../host-bridge/scene-helpers.js';
import {
  AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY,
  AUTO_EXPOSURE_STATE_BUFFER_BYTES,
  type AutoExposureCapabilityWarning,
  createAutoExposureKernelFeature,
} from '../pipeline/features/auto-exposure-feature.js';
import { createCameraPostEffectsKernelFeature } from '../pipeline/features/camera-post-effects-feature.js';
import { SCENE_VELOCITY_EXTRA_KEY } from '../pipeline/features/scene-velocity-feature.js';
import { StandardPreExposureController } from '../pipeline/pre-exposure.js';

const POST_SCENE_COLOR_HALF_EXTRA_SLOT = 'post-scene-color-half';
const GPU_BUFFER_STORAGE = 0x80;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

interface RecordedBuffer {
  readonly id: BufferId;
  readonly desc: KernelBufferDesc;
  readonly initialBytes: Uint8Array | undefined;
}

interface RecordedShader {
  readonly id: ShaderProgramId;
  readonly desc: KernelShaderProgramDesc;
}

interface MockAssetsHarness {
  readonly assets: KernelOwnedAssetApi;
  readonly buffers: RecordedBuffer[];
  readonly shaders: RecordedShader[];
  readonly bufferWrites: {
    readonly id: BufferId;
    readonly offset: number;
    readonly length: number;
  }[];
}

function createMockAssets(): MockAssetsHarness {
  let nextId = 1;
  const buffers: RecordedBuffer[] = [];
  const shaders: RecordedShader[] = [];
  const bufferWrites: {
    readonly id: BufferId;
    readonly offset: number;
    readonly length: number;
  }[] = [];

  const assets: KernelOwnedAssetApi = {
    registerShaderProgram(desc: KernelShaderProgramDesc) {
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, desc });
      return ok(id);
    },
    destroyShaderProgram() {},
    createBuffer(desc: KernelBufferDesc, initialData?: Uint8Array) {
      const id = nextId++ as BufferId;
      const copy =
        initialData !== undefined
          ? new Uint8Array(
              initialData.buffer.slice(
                initialData.byteOffset,
                initialData.byteOffset + initialData.byteLength,
              ),
            )
          : undefined;
      buffers.push({ id, desc, initialBytes: copy });
      return ok(id);
    },
    writeBuffer(id: BufferId, offset: number, data: Uint8Array) {
      bufferWrites.push({ id, offset, length: data.byteLength });
      return ok(undefined);
    },
    destroyBuffer() {},
    createTexture() {
      return ok(nextId++ as never);
    },
    destroyTexture() {},
    createSampler() {
      return ok(nextId++ as SamplerId);
    },
    destroySampler() {},
    createMesh() {
      return ok(nextId++ as never);
    },
    destroyMesh() {},
    createMaterial() {
      return ok(nextId++ as never);
    },
    destroyMaterial() {},
    createPipeline() {
      return ok(nextId++ as never);
    },
    destroyPipeline() {},
  } as unknown as KernelOwnedAssetApi;

  return { assets, buffers, shaders, bufferWrites };
}

function makeIdentityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function makeStandardFrame(
  overrides: Partial<KernelStandardPipelineFrame> = {},
): KernelStandardPipelineFrame {
  const vp = makeIdentityMat4();
  const camera: KernelStandardCameraInput = {
    viewProj: vp,
    position: [0, 0, 5],
    near: 0.1,
    far: 100,
    autoExposure: {
      mode: 'auto',
      compensationEv: 0,
      minBrightness: -8,
      maxBrightness: 8,
      rates: [3, 1],
      fallback: 1.0,
    },
    ...(overrides.camera ?? {}),
  };
  return {
    width: 128,
    height: 128,
    sampleCount: 1,
    deltaSeconds: 1 / 60,
    postSampler: 1 as SamplerId,
    motionBlur: EMPTY_MOTION_BLUR_HANDLES,
    ...overrides,
    camera,
  } as KernelStandardPipelineFrame;
}

interface DecodedCommands {
  readonly computePasses: {
    readonly dispatches: {
      readonly shader: number;
      readonly x: number;
      readonly y: number;
      readonly z: number;
    }[];
  }[];
  readonly copyTexToBuf: {
    readonly srcTex: number;
    readonly dstBuf: number;
    readonly width: number;
    readonly height: number;
    readonly bytesPerRow: number;
  }[];
  readonly bindingSets: Map<
    number,
    {
      readonly slot: number;
      readonly kind: number;
      readonly handle: number;
      readonly extra: number;
    }[]
  >;
}

function wordAt(words: Uint32Array, idx: number): number {
  return words[idx] ?? 0;
}

function decodeBindingSetEntries(
  words: Uint32Array,
  offset: number,
  count: number,
): {
  readonly slot: number;
  readonly kind: number;
  readonly handle: number;
  readonly extra: number;
}[] {
  const entries: { slot: number; kind: number; handle: number; extra: number }[] = [];
  for (let e = 0; e < count; e++) {
    const meta = wordAt(words, offset + e * 3);
    entries.push({
      slot: meta & 0xffff,
      kind: meta >>> 16,
      handle: wordAt(words, offset + e * 3 + 1),
      extra: wordAt(words, offset + e * 3 + 2),
    });
  }
  return entries;
}

function decodeRecordedCommands(words: Uint32Array): DecodedCommands {
  const computePasses: { dispatches: { shader: number; x: number; y: number; z: number }[] }[] = [];
  const copyTexToBuf: {
    srcTex: number;
    dstBuf: number;
    width: number;
    height: number;
    bytesPerRow: number;
  }[] = [];
  const bindingSets = new Map<
    number,
    { slot: number; kind: number; handle: number; extra: number }[]
  >();
  let activeCompute:
    | { dispatches: { shader: number; x: number; y: number; z: number }[] }
    | undefined;

  let i = 0;
  while (i < words.length) {
    const header = wordAt(words, i);
    const op = header & 0xffff;
    const len = Math.max(1, header >>> 16);
    if (op === CMD_BEGIN_COMPUTE_PASS) {
      activeCompute = { dispatches: [] };
      computePasses.push(activeCompute);
    } else if (op === CMD_END_COMPUTE_PASS) {
      activeCompute = undefined;
    } else if (op === CMD_DISPATCH && activeCompute !== undefined) {
      activeCompute.dispatches.push({
        shader: wordAt(words, i + 1),
        x: wordAt(words, i + 5),
        y: wordAt(words, i + 6),
        z: wordAt(words, i + 7),
      });
    } else if (op === CMD_COPY_TEXTURE) {
      const dstMeta = wordAt(words, i + 4);
      if ((dstMeta & COPY_TEX_TO_BUFFER_FLAG) !== 0) {
        copyTexToBuf.push({
          srcTex: wordAt(words, i + 1),
          dstBuf: wordAt(words, i + 3),
          bytesPerRow: dstMeta & 0x7fff_ffff,
          width: wordAt(words, i + 5),
          height: wordAt(words, i + 6),
        });
      }
    } else if (op === CMD_DEF_BINDING_SET) {
      bindingSets.set(
        wordAt(words, i + 1),
        decodeBindingSetEntries(words, i + 3, wordAt(words, i + 2)),
      );
    }
    i += len;
  }
  return { computePasses, copyTexToBuf, bindingSets };
}

describe('Stream C2: Auto-Exposure (1-Pass Compute & WebGL2 UBO-Persistent Raster)', () => {
  it('keeps outdoor gain below 1e-4 and never reuses another view’s delayed readback', () => {
    const { assets } = createMockAssets();
    const meter = createAutoExposureKernelFeature(assets, { mode: 'auto' }).unwrap();
    const controller = new StandardPreExposureController();
    const sample = Math.fround(6.0593472881e-5);
    const bytes = new Uint8Array(Float32Array.of(sample, 1, 2, sample / 2).buffer);
    const backend = { ...assets, beginReadBuffer: () => 1, pollReadBuffer: () => bytes };
    const prepare = (viewHistoryKey: string) =>
      controller.prepareFrame(
        backend,
        {
          camera: { ...makeStandardFrame().camera, viewHistoryKey },
          width: 1920,
          height: 1080,
          lights: [],
        },
        false,
        [meter.feature],
        1920,
        1080,
      );
    expect(prepare('outdoor').preExposure).toBe(1);
    controller.commitSubmitted(backend);
    const measured = prepare('outdoor');
    expect(measured.preExposure).toBe(sample);
    expect(measured.oneOverPreExposure * sample).toBeCloseTo(1, 6);
    expect(measured.prevSceneColorPreExposureCorrection).toBe(sample);
    controller.commitSubmitted(backend);
    expect(prepare('other-camera').preExposure).toBe(1);
    controller.discardSubmitted();
    expect(prepare('outdoor').prevSceneColorPreExposureCorrection).toBe(1);
    meter.dispose();
  });

  it('Compute path fuses clear/histogram/adapt into 1 compute pass auto-exposure-meter and deletes halfResFeature', () => {
    const harness = createMockAssets();
    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      storageBuffersPerShaderStage: 8,
      mode: 'auto',
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    const ae = aeRes.value;

    expect(ae.halfResFeature).toBeUndefined();
    expect(harness.shaders.some((s) => s.desc.label === 'post-scene-color-half')).toBe(false);
    expect(ae.inspect().executionPath).toBe('compute');

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width: 128, height: 128 },
        () => 10 as TextureOrTempId,
      )
      .unwrap();
    const halfColor = builder
      .importTexture(
        POST_SCENE_COLOR_HALF_EXTRA_SLOT,
        { format: 'rgba16float', width: 64, height: 64 },
        () => 11 as TextureOrTempId,
      )
      .unwrap();
    const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const targets = createPipelineTargets({
      sceneColor,
      outputTarget: output,
      extras: { [POST_SCENE_COLOR_HALF_EXTRA_SLOT]: halfColor },
    });

    expect(ae.feature.install(builder, targets).ok).toBe(true);
    expect(targets.extraBuffers[AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY]).toBeDefined();
    expect(targets.extras['auto-exposure-candidate-tex']).toBeUndefined();

    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const info = compiled.inspect();
    const computePasses = info.passes.filter((p) => p.kind === 'compute');
    expect(computePasses.map((p) => p.name)).toEqual(['auto-exposure-meter']);

    const recorder = new FrameRecorder();
    compiled.record(recorder, makeStandardFrame());
    const decoded = decodeRecordedCommands(recorder.commandSlice);
    expect(decoded.computePasses).toHaveLength(1);
    expect(decoded.computePasses[0]?.dispatches.map((d) => [d.x, d.y, d.z])).toEqual([
      [1, 1, 1],
      [2, 2, 1],
      [1, 1, 1],
    ]);

    const halfShader = harness.shaders.find(
      (s) => s.desc.computeEntryPoint === 'auto_exposure_histogram_half',
    );
    expect(decoded.computePasses[0]?.dispatches[1]?.shader).toBe(halfShader?.id);

    const stateBufs = harness.buffers.filter((b) => b.desc.label?.includes('.state-'));
    expect(stateBufs).toHaveLength(2);
    for (const sb of stateBufs) {
      expect(sb.desc.size).toBe(AUTO_EXPOSURE_STATE_BUFFER_BYTES);
    }

    const candFrame0 = ae.getCandidateBufferId();
    expect(candFrame0).toBe(stateBufs[1]?.id);
    expect(ae.inspect().actualState).toBe('preparing');
    ae.feature.onFrameDiscarded?.();
    recorder.reset();
    compiled.record(recorder, makeStandardFrame());
    expect(ae.getCandidateBufferId()).toBe(candFrame0);
    ae.feature.onFrameSubmitted?.();
    expect(ae.inspect().actualState).toBe('gpu-resident');
    recorder.reset();
    compiled.record(recorder, makeStandardFrame());
    const candFrame1 = ae.getCandidateBufferId();
    expect(candFrame1).toBe(stateBufs[0]?.id);

    ae.dispose();
  });

  it('Compute path falls back to sceneColor when post-scene-color-half is absent', () => {
    const harness = createMockAssets();
    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      mode: 'auto',
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    const ae = aeRes.value;

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width: 128, height: 128 },
        () => 10 as TextureOrTempId,
      )
      .unwrap();
    const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const targets = createPipelineTargets({ sceneColor, outputTarget: output });

    expect(ae.feature.install(builder, targets).ok).toBe(true);
    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const recorder = new FrameRecorder();
    compiled.record(recorder, makeStandardFrame());
    const decoded = decodeRecordedCommands(recorder.commandSlice);

    const fullShader = harness.shaders.find(
      (s) => s.desc.computeEntryPoint === 'auto_exposure_histogram',
    );
    expect(decoded.computePasses).toHaveLength(1);
    expect(decoded.computePasses[0]?.dispatches[1]?.shader).toBe(fullShader?.id);
    ae.dispose();
  });

  it('Compute path falls back to Raster when storageBuffersPerShaderStage < 2', () => {
    const harness = createMockAssets();
    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      storageBuffersPerShaderStage: 1,
      rgba32floatRenderable: true,
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    expect(aeRes.value.inspect().executionPath).toBe('raster');
    expect(harness.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
    expect(harness.buffers.some((b) => (b.desc.usage & GPU_BUFFER_STORAGE) !== 0)).toBe(false);
    aeRes.value.dispose();
  });

  it('WebGL2 Raster path uses rgba32float adaptedTex, 2x256B UBO ping-pong without STORAGE, preserves GPU validFlag, and copies via copyTextureToBuffer', () => {
    const harness = createMockAssets();
    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: false,
      rgba32floatRenderable: true,
      mode: 'auto',
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    const ae = aeRes.value;

    expect(ae.inspect().executionPath).toBe('raster');
    expect(harness.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
    expect(harness.buffers.some((b) => (b.desc.usage & GPU_BUFFER_STORAGE) !== 0)).toBe(false);

    const stateBufs = harness.buffers.filter((b) => b.desc.label?.includes('.state-'));
    expect(stateBufs).toHaveLength(2);
    for (const sb of stateBufs) {
      expect(sb.desc.size).toBe(AUTO_EXPOSURE_STATE_BUFFER_BYTES);
      expect((sb.desc.usage & GPU_BUFFER_STORAGE) === 0).toBe(true);
      expect(sb.initialBytes).toBeDefined();
      if (sb.initialBytes === undefined) return;
      const initF32 = new Float32Array(sb.initialBytes.buffer, 0, 4);
      expect(initF32[0]).toBeCloseTo(1.0);
      expect(initF32[1]).toBe(0.0);
    }

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width: 64, height: 64 },
        () => 10 as TextureOrTempId,
      )
      .unwrap();
    const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const targets = createPipelineTargets({ sceneColor, outputTarget: output });

    expect(ae.feature.install(builder, targets).ok).toBe(true);
    expect(targets.extraBuffers[AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY]).toBeDefined();
    expect(targets.extras['auto-exposure-candidate-tex']).toBeUndefined();

    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const info = compiled.inspect();
    const adaptedInfo = info.resources.find((r) => r.name.endsWith('.adapted'));
    expect(adaptedInfo).toBeDefined();
    if (adaptedInfo === undefined) return;
    expect(adaptedInfo.format).toBe('rgba32float');
    expect(adaptedInfo.width).toBe(1);
    expect(adaptedInfo.height).toBe(1);
    expect(
      (adaptedInfo.derivedUsage &
        (GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING)) ===
        (GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING),
    ).toBe(true);

    expect(info.passes.map((p) => p.name)).toContain('auto-exposure-adapt-raster');
    expect(info.passes.map((p) => p.name)).toContain('auto-exposure-publish-candidate');
    expect(info.passes.find((p) => p.name === 'auto-exposure-publish-candidate')?.kind).toBe(
      'copy-texture-to-buffer',
    );

    const recorder = new FrameRecorder();
    const stateA = stateBufs[0]?.id;
    const stateB = stateBufs[1]?.id;
    expect(stateA).toBeDefined();
    expect(stateB).toBeDefined();
    if (stateA === undefined || stateB === undefined) return;

    // Frame 0: reads stateA, copies adaptedTex -> stateB (bytesPerRow = 256)
    compiled.record(recorder, makeStandardFrame());
    const f0 = decodeRecordedCommands(recorder.commandSlice);
    expect(f0.copyTexToBuf).toHaveLength(1);
    expect(f0.copyTexToBuf[0]?.dstBuf).toBe(stateB);
    expect(f0.copyTexToBuf[0]?.width).toBe(1);
    expect(f0.copyTexToBuf[0]?.height).toBe(1);
    expect(f0.copyTexToBuf[0]?.bytesPerRow).toBe(256);
    expect(ae.getCandidateBufferId()).toBe(stateB);

    const f0BoundPrev = [...f0.bindingSets.values()]
      .flat()
      .find((e) => e.slot === 3 && e.kind === BINDING_KIND_BUFFER);
    expect(f0BoundPrev?.handle).toBe(stateA);

    ae.feature.onFrameSubmitted?.();
    // Frame 1: flips parity -> reads stateB (preserving GPU validFlag == 1.0!), copies -> stateA
    recorder.reset();
    compiled.record(recorder, makeStandardFrame());
    const f1 = decodeRecordedCommands(recorder.commandSlice);
    expect(f1.copyTexToBuf).toHaveLength(1);
    expect(f1.copyTexToBuf[0]?.dstBuf).toBe(stateA);
    expect(ae.getCandidateBufferId()).toBe(stateA);

    const f1BoundPrev = [...f1.bindingSets.values()]
      .flat()
      .find((e) => e.slot === 3 && e.kind === BINDING_KIND_BUFFER);
    expect(f1BoundPrev?.handle).toBe(stateB);

    ae.feature.onFrameSubmitted?.();
    // Frame 2 (manual mode): skips copyTextureToBuffer and publishes neutral candidate without clobbering stateBufs
    ae.setParams({ mode: 'manual' });
    recorder.reset();
    compiled.record(recorder, makeStandardFrame());
    const f2 = decodeRecordedCommands(recorder.commandSlice);
    expect(f2.copyTexToBuf).toHaveLength(0);
    const neutralBuf = harness.buffers.find((b) => b.desc.label?.includes('.neutral-candidate'));
    expect(ae.getCandidateBufferId()).toBe(neutralBuf?.id);

    // ZERO CPU overwrites of persistent state buffers across all frames!
    const stateCpuWrites = harness.bufferWrites.filter((w) => w.id === stateA || w.id === stateB);
    expect(stateCpuWrites).toHaveLength(0);

    ae.dispose();
  });

  it('WebGL2 Raster path degrades gracefully with neutral [1.0, 0.0, 0.18, 0.0] UBO when rgba32floatRenderable is false', () => {
    const harness = createMockAssets();
    const warnings: AutoExposureCapabilityWarning[] = [];
    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: false,
      rgba32floatRenderable: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    const ae = aeRes.value;

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe('auto-exposure-capability-unavailable');
    expect(warnings[0]?.capability).toBe('rgba32float-renderable');
    expect(ae.inspect().actualState).toBe('degraded');
    expect(ae.inspect().executionPath).toBe('degraded');
    expect(harness.shaders).toHaveLength(0);

    const neutral = harness.buffers.find((b) => b.desc.label?.includes('.neutral-candidate'));
    expect(neutral).toBeDefined();
    if (neutral === undefined || neutral.initialBytes === undefined) return;
    expect(neutral.desc.size).toBe(256);
    expect((neutral.desc.usage & GPU_BUFFER_STORAGE) === 0).toBe(true);
    const vals = new Float32Array(neutral.initialBytes.buffer, 0, 4);
    expect(vals[0]).toBeCloseTo(1.0);
    expect(vals[1]).toBe(0.0);
    expect(vals[2]).toBeCloseTo(0.18);
    expect(vals[3]).toBe(0.0);

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width: 64, height: 64 },
        () => 10 as TextureOrTempId,
      )
      .unwrap();
    const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const targets = createPipelineTargets({ sceneColor, outputTarget: output });

    expect(ae.feature.install(builder, targets).ok).toBe(true);
    expect(targets.extraBuffers[AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY]).toBeDefined();
    expect(targets.extraBufferResolvers[AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY]?.()).toBe(neutral?.id);

    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    expect(compiled.inspect().passes).toHaveLength(0);
    expect(compiled.inspect().resources.some((r) => r.format === 'rgba32float')).toBe(false);

    ae.dispose();
  });

  it('defaults auto compensationEv to +1.0 EV when omitted and honors explicit 0 EV', () => {
    const harness = createMockAssets();
    const autoDefault = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      mode: 'auto',
    }).unwrap();
    expect(autoDefault.inspect().compensationEv).toBe(1.0);
    autoDefault.dispose();

    const autoExplicitZero = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      mode: 'auto',
      compensationEv: 0,
    }).unwrap();
    expect(autoExplicitZero.inspect().compensationEv).toBe(0);
    autoExplicitZero.dispose();
  });
});

describe('Stream C2: Motion Blur WebGL2 Capability Gate & Infinite Reverse-Z', () => {
  it('never compiles compute shaders or allocates STORAGE buffers when supportsCompute or supportsStorageTexture is false', () => {
    for (const caps of [
      { supportsCompute: false, supportsStorageTexture: true },
      { supportsCompute: true, supportsStorageTexture: false },
      { supportsCompute: false, supportsStorageTexture: false },
    ]) {
      const harness = createMockAssets();
      const mb = new MotionBlurResources(harness.assets, 'rgba16float', {
        ...caps,
        rg16floatRenderable: true,
      });
      mb.setVelocityViewProvider(() => new Uint8Array(1408));

      const cam: KernelStandardCameraInput = {
        viewProj: makeIdentityMat4(),
        position: [0, 0, 5],
        near: 0.1,
        far: Number.POSITIVE_INFINITY,
        motionBlur: {
          shutterAngle: 180,
          maxRadiusPixels: 16,
          sampleCount: 8,
          targetFps: 60,
          deltaSeconds: 1 / 60,
        },
      };

      const handles = mb.prepareFrame(cam, 256, 256, false);
      expect(handles.computeTileShader).toBe(0);
      expect(handles.computeReconstructShader).toBe(0);
      expect(handles.computeTileBuf).toBe(0);
      expect(handles.rasterTileMaxShader).toBeGreaterThan(0);
      expect(handles.rasterNeighborMaxShader).toBeGreaterThan(0);
      expect(handles.shader).toBeGreaterThan(0);
      expect(handles.msaaShader).toBe(0);
      expect(handles.rasterTileMaxMsaaShader).toBe(0);

      expect(harness.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
      expect(
        harness.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d')),
      ).toBe(false);
      expect(harness.buffers.some((b) => (b.desc.usage & GPU_BUFFER_STORAGE) !== 0)).toBe(false);

      mb.dispose();
    }
  });

  it('emits 3-pass raster tile-max -> neighbor-max -> gather on WebGL2 and respects rg16floatRenderable', () => {
    for (const rg16floatRenderable of [true, false]) {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder
        .importTexture(
          'scene-color',
          { format: 'rgba16float', width: 256, height: 128 },
          () => 1 as TextureOrTempId,
        )
        .unwrap();
      const mainDepth = builder
        .importTexture(
          'scene-depth',
          { format: 'depth32float', width: 256, height: 128 },
          () => 2 as TextureOrTempId,
        )
        .unwrap();
      const sceneVel = builder
        .importTexture(
          SCENE_VELOCITY_EXTRA_KEY,
          { format: 'r32uint', width: 256, height: 128 },
          () => 3 as TextureOrTempId,
        )
        .unwrap();
      const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
      const targets = createPipelineTargets({
        sceneColor,
        sceneDepth: mainDepth,
        outputTarget: output,
        extras: { [SCENE_VELOCITY_EXTRA_KEY]: sceneVel },
      });

      const res = addMotionBlurPass(builder, targets, mainDepth, 'rgba16float', false, false, {
        supportsStorageTexture: false,
        rg16floatRenderable,
      });
      expect(res.ok).toBe(true);

      const compiled = builder.compile({ surfaceSize: { width: 256, height: 128 } }).unwrap();
      const info = compiled.inspect();
      expect(info.passes.map((p) => p.name)).toEqual([
        'motion-blur-tile-max-raster',
        'motion-blur-neighbor-max-raster',
        'motion-blur-gather-raster',
      ]);
      expect(info.passes.every((p) => p.kind === 'raster')).toBe(true);

      const expectedTileFormat = rg16floatRenderable ? 'rg16float' : 'rgba16float';
      expect(info.resources.find((r) => r.name === 'motion-blur-tile-max')?.format).toBe(
        expectedTileFormat,
      );
      expect(info.resources.find((r) => r.name === 'motion-blur-neighbor-max')?.format).toBe(
        expectedTileFormat,
      );
    }
  });

  it('linearizes infinite and finite Reverse-Z depth without NaN', () => {
    const out = new Float32Array(MOTION_BLUR_UBO_FLOATS);
    const mbInput = {
      shutterAngle: 180,
      maxRadiusPixels: 16,
      sampleCount: 8,
      targetFps: 60,
      deltaSeconds: 1 / 60,
    };

    // Infinite Reverse-Z (far = Infinity): linear = near / deviceZ
    packMotionBlurUniform(
      {
        viewProj: makeIdentityMat4(),
        position: [0, 0, 0],
        near: 0.25,
        far: Number.POSITIVE_INFINITY,
      },
      mbInput,
      256,
      256,
      out,
    );
    const infParams: readonly [number, number, number, number] = [
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 1] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 2] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 3] ?? 0,
    ];
    expect(infParams[0]).toBeCloseTo(0.25);
    expect(infParams[1]).toBe(0);
    expect(linearizeMotionBlurReverseZ(1.0, infParams)).toBeCloseTo(0.25, 5);
    expect(linearizeMotionBlurReverseZ(0.05, infParams)).toBeCloseTo(5.0, 4);
    expect(Number.isFinite(linearizeMotionBlurReverseZ(0.0, infParams))).toBe(true);

    // Finite Reverse-Z (near = 0.1, far = 100)
    packMotionBlurUniform(
      { viewProj: makeIdentityMat4(), position: [0, 0, 0], near: 0.1, far: 100 },
      mbInput,
      256,
      256,
      out,
    );
    const finParams: readonly [number, number, number, number] = [
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 1] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 2] ?? 0,
      out[MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 3] ?? 0,
    ];
    expect(linearizeMotionBlurReverseZ(1.0, finParams)).toBeCloseTo(0.1, 5);
    expect(linearizeMotionBlurReverseZ(0.001, finParams)).toBeCloseTo(50.025, 1);
  });
});

describe('Stream C2: Camera Post Effects Stage Alignment & Active State', () => {
  it('registers in after-motion-blur before post-scene-color-half and auto-exposure and exposes hasActiveEffects()', () => {
    const harness = createMockAssets();
    const postRes = createCameraPostEffectsKernelFeature(harness.assets);
    expect(postRes.ok).toBe(true);
    if (!postRes.ok) return;
    const post = postRes.value;

    expect(post.feature.stage).toBe('after-motion-blur');
    expect(post.feature.before).toEqual(['kernel.post-scene-color-half', 'kernel.auto-exposure']);
    expect(post.hasActiveEffects()).toBe(false);

    const changed = post.setEffects([
      {
        shaderKey: 'tint-hdr',
        code: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } @fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
        usesDepth: false,
        paramBytes: new Uint8Array(16),
      },
    ]);
    expect(changed).toBe(true);
    expect(post.hasActiveEffects()).toBe(true);

    const aeRes = createAutoExposureKernelFeature(harness.assets, {
      supportsCompute: true,
      mode: 'auto',
    });
    expect(aeRes.ok).toBe(true);
    if (!aeRes.ok) return;
    const ae = aeRes.value;

    const halfFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.post-scene-color-half',
      stage: 'after-motion-blur',
      install(builder, targets) {
        const src = targets.currentColor ?? targets.sceneColor;
        const halfRes = builder.createTexture(POST_SCENE_COLOR_HALF_EXTRA_SLOT, {
          format: 'rgba16float',
          scale: 0.5,
        });
        if (!halfRes.ok) return halfRes;
        const pass = builder.addRasterPass(POST_SCENE_COLOR_HALF_EXTRA_SLOT, {
          reads: [src],
          colorAttachments: [
            { target: halfRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
        if (!pass.ok) return pass;
        targets.setExtra?.(POST_SCENE_COLOR_HALF_EXTRA_SLOT, halfRes.value);
        return ok(undefined);
      },
    };

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width: 128, height: 128 },
        () => 1 as TextureOrTempId,
      )
      .unwrap();
    const output = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const targets = createPipelineTargets({ sceneColor, outputTarget: output });

    // Install in reverse order to prove topological ordering enforces exact stage sequence without cycles.
    const installRes = builder.installFeatures(
      'after-motion-blur',
      [ae.feature, halfFeature, post.feature],
      targets,
    );
    expect(installRes.ok).toBe(true);

    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const passNames = compiled.inspect().passes.map((p) => p.name);
    expect(passNames).toEqual([
      'kernel.camera-post-effects.pass-0',
      'post-scene-color-half',
      'auto-exposure-meter',
    ]);

    post.setEffects([]);
    expect(post.hasActiveEffects()).toBe(false);
    post.dispose();
    ae.dispose();
  });
});

describe('Bilateral local exposure', () => {
  const settings = {
    highlightContrastScale: 0.8,
    shadowContrastScale: 0.8,
    detailStrength: 1,
    blurredLuminanceBlend: 0.6,
    blurredLuminanceKernelSizePercent: 50,
    middleGreyBias: 0,
  };
  it('keeps the original graph key on disable and changes it at the horizontal blur transition', () => {
    const harness = createMockAssets();
    const resources = new LocalExposureResources(harness.assets);
    const host = {
      supportsCompute: true,
      supportsScene4Bgl: true,
      float16Filterable: true,
      r16floatRenderable: true,
      rgba16floatRenderable: true,
    } as Parameters<typeof resources.prepareGraph>[1];
    const base = {
      topology: { surfaceWidth: 3840, surfaceHeight: 2160 } as KernelStandardGraphTopology,
      topoKey: 'test',
    };
    const frame = makeStandardFrame();
    const prepare = (localExposure: KernelStandardCameraInput['localExposure']) =>
      resources.prepareGraph(
        base,
        host,
        { ...frame, camera: { ...frame.camera, localExposure } } as Parameters<
          typeof resources.prepareGraph
        >[2],
        [],
        'rgba16float',
      );
    expect(prepare(undefined)).toBe(base);
    expect(harness.buffers).toHaveLength(0);
    expect(prepare(settings).topology.localExposure).toBe('fast');
    const fast = prepare(settings);
    const gridOnly = prepare({ ...settings, blurredLuminanceBlend: 0 });
    expect(gridOnly.topology.localExposure).toBe('grid');
    expect(gridOnly.topoKey).not.toBe(fast.topoKey);
    expect(prepare(settings).topoKey).toBe(fast.topoKey);
    const full = prepare({ ...settings, blurredLuminanceKernelSizePercent: 10 });
    expect(full.topology.localExposure).toBe('full');
    expect(full.topoKey).not.toBe(fast.topoKey);
    // Keep the view and filter fixed while changing only the effective post-processing tier.
    const modes = (width: number) => {
      base.topology = { ...base.topology, surfaceWidth: width };
      return ([0, 1, 2, 3, 4] as const).map(
        (blurTier) => prepare({ ...settings, blurTier }).topology.localExposure,
      );
    };
    expect(modes(1280)).toEqual(['fast', 'fast', 'fast', 'full', 'full']);
    expect(modes(384)).toEqual(['fast', 'fast', 'fast', 'full', 'full']);
    expect(modes(256)).toEqual(['fast', 'fast', 'full', 'full', 'full']);
    expect(modes(128)).toEqual(['fast', 'full', 'full', 'full', 'full']);
    expect(prepare(undefined)).toBe(base);
    expect(resources.status).toBe('off');
    expect(resources.active).toBeUndefined();
    resources.dispose();
  });
  it('rolls back a rejected shader and can recover without stale handles', () => {
    const harness = createMockAssets();
    const released: number[] = [];
    let reject = true;
    const resources = new LocalExposureResources({
      ...harness.assets,
      registerShaderProgram(desc) {
        if (reject && desc.fragmentEntryPoint === 'setup_log')
          return kernelErr(
            'kernel-shader-compile-failed',
            'local-exposure',
            'log luminance program',
            'test rejection',
          );
        return harness.assets.registerShaderProgram(desc);
      },
      destroyShaderProgram(id) {
        released.push(id);
        return ok(undefined);
      },
      destroyBuffer(id) {
        released.push(id);
        return ok(undefined);
      },
    });
    expect(resources.prepare(256, 128).ok).toBe(false);
    expect(released).toEqual([...harness.shaders.map((s) => s.id), harness.buffers[0]?.id]);
    reject = false;
    const recovered = resources.prepare(256, 128).unwrap();
    expect(released).not.toContain(recovered.grid);
    resources.dispose();
    resources.dispose();
    expect(new Set(released).size).toBe(released.length);
    expect(released).toHaveLength(9);
  });
  it('keeps the engine baseline neutral and allocates a single resizable 32-bin grid on demand', () => {
    const harness = createMockAssets();
    const resources = new LocalExposureResources(harness.assets);
    expect(localExposureActive(undefined)).toBe(false);
    expect(
      localExposureActive({
        ...settings,
        highlightContrastScale: 1,
        shadowContrastScale: 1,
        middleGreyBias: 2,
      }),
    ).toBe(false);
    expect(localExposureActive({ ...settings, shadowContrastScale: NaN })).toBe(false);
    expect(harness.buffers).toHaveLength(0);
    expect(localExposureActive(settings)).toBe(true);
    const handles = resources.prepare(3840, 2160).unwrap();
    expect(harness.buffers[0]?.desc.size).toBe(30 * 17 * 32 * 8);
    expect(resources.prepare(960, 540).unwrap()).toBe(handles);
    expect(resources.prepare(3841, 2160).unwrap().grid).not.toBe(handles.grid);
    expect(harness.shaders).toHaveLength(5);
    resources.dispose();
  });
  it('reports unsupported device and target routing separately from neutral settings', () => {
    const host = {
      supportsCompute: true,
      supportsScene4Bgl: true,
      float16Filterable: true,
      r16floatRenderable: true,
      rgba16floatRenderable: true,
    };
    expect(localExposureRoute(settings, host, 'rgba16float', true)).toBe('bilateral');
    expect(localExposureRoute(undefined, host, 'rgba16float', true)).toBe('off');
    expect(localExposureRoute(settings, host, 'rgba8unorm', true)).toBe('unsupported-target');
    expect(localExposureRoute(settings, host, 'rgba16float', false)).toBe('unsupported-target');
    for (const key of Object.keys(host))
      expect(localExposureRoute(settings, { ...host, [key]: false }, 'rgba16float', true)).toBe(
        'unsupported-device',
      );
  });
  it.each([
    { bloomEnabled: false, blur: true },
    { bloomEnabled: true, blur: true },
    { bloomEnabled: false, blur: false },
    { bloomEnabled: true, blur: false },
  ])('keeps HDR and metering inputs separate (bloom $bloomEnabled, blur $blur)', ({
    bloomEnabled,
    blur,
  }) => {
    const harness = createMockAssets();
    const width = 259,
      height = 131;
    const resources = new LocalExposureResources(harness.assets);
    const localExposure = resources.prepare(width, height).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .importTexture(
        'scene-color',
        { format: 'rgba16float', width, height },
        () => 99 as TextureOrTempId,
      )
      .unwrap();
    const half = builder
      .importTexture(
        'post-scene-color-half',
        { format: 'rgba16float', width: 130, height: 66 },
        () => 98 as TextureOrTempId,
      )
      .unwrap();
    const targets = createPipelineTargets({
      sceneColor,
      outputTarget: builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap(),
      extras: { 'post-scene-color-half': half },
    });
    const ae = createAutoExposureKernelFeature(harness.assets, {
      mode: 'auto',
    }).unwrap();
    ae.feature.install(builder, targets).unwrap();
    const result = addLocalExposurePasses(
      builder,
      {
        surfaceWidth: width,
        surfaceHeight: height,
        localExposure: blur ? 'full' : 'grid',
        bloomEnabled,
      } as KernelStandardGraphTopology,
      targets,
      half,
    ).unwrap();
    expect(targets.currentColor).toEqual(sceneColor);
    expect(result.scene).not.toEqual(sceneColor);
    expect(result.bloom === half).toBe(!bloomEnabled);
    const graph = builder.compile({ surfaceSize: { width, height } }).unwrap();
    const names = graph.inspect().passes.map((p) => p.name);
    expect(names.includes('local-exposure-bloom')).toBe(bloomEnabled);
    expect(names.filter((name) => name.startsWith('local-exposure-'))).toEqual([
      'local-exposure-grid-build',
      ...(blur
        ? [
            'local-exposure-down-4',
            'local-exposure-down-8',
            'local-exposure-down-16',
            'local-exposure-log',
            'local-exposure-blur-x',
            'local-exposure-blur-y',
          ]
        : []),
      'local-exposure-scene',
      ...(bloomEnabled ? ['local-exposure-bloom'] : []),
    ]);
    expect(names.indexOf('auto-exposure-meter')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('auto-exposure-meter')).toBeLessThan(
      names.indexOf('local-exposure-scene'),
    );
    const recorder = new FrameRecorder();
    const frame = makeStandardFrame({
      width,
      height,
      localExposure,
      camera: {
        ...makeStandardFrame().camera,
        localExposure: { ...settings, blurredLuminanceBlend: blur ? 0.6 : 0 },
      },
    });
    graph.record(recorder, frame);
    const passes = decodeRecordedCommands(recorder.commandSlice).computePasses;
    expect(
      passes
        .flatMap((p) => p.dispatches)
        .find((d) => d.shader === localExposure.shaders.build_grid),
    ).toMatchObject({ x: 3, y: 2, z: 1 });
    resources.dispose();
    ae.dispose();
  });
});

describe('buildCameraBasePostInput: unified auto-exposure default & non-binary bloom warning', () => {
  const baseCam = {
    near: 0.1,
    far: 1000,
    fov: Math.PI / 4,
    exposure: 1,
    bloom: 0,
    bloomThreshold: -1,
    bloomIntensity: 0.09,
    bloomRadius: 0,
    exposureMode: 1,
    compensationEv: 1.0,
    temperature: 6500,
    tint: 0,
  };

  it('defaults non-finite auto compensationEv to +1.0 EV while preserving explicit 0 and negative values', () => {
    const defaulted = buildCameraBasePostInput(
      { ...baseCam, compensationEv: Number.NaN },
      undefined,
      undefined,
      1280,
      720,
      1,
      1,
    ) as { autoExposure?: { compensationEv: number } };
    expect(defaulted.autoExposure?.compensationEv).toBe(1.0);

    const zero = buildCameraBasePostInput(
      { ...baseCam, compensationEv: 0 },
      undefined,
      undefined,
      1280,
      720,
      1,
      1,
    ) as { autoExposure?: { compensationEv: number } };
    expect(zero.autoExposure?.compensationEv).toBe(0);

    const negative = buildCameraBasePostInput(
      { ...baseCam, compensationEv: -0.5 },
      undefined,
      undefined,
      1280,
      720,
      1,
      1,
    ) as { autoExposure?: { compensationEv: number } };
    expect(negative.autoExposure?.compensationEv).toBe(-0.5);
  });

  it('warns once and disables bloom when Camera.bloom receives a non-0/1 float such as 0.14', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = buildCameraBasePostInput(
        { ...baseCam, bloom: 0.14, bloomIntensity: 0.24 },
        undefined,
        undefined,
        1280,
        720,
        1,
        1,
      );
      const second = buildCameraBasePostInput(
        { ...baseCam, bloom: 0.14, bloomIntensity: 0.24 },
        undefined,
        undefined,
        1280,
        720,
        1,
        1,
      );
      expect(first.bloom).toBeUndefined();
      expect(second.bloom).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('BLOOM_ENABLED');

      const enabled = buildCameraBasePostInput(
        { ...baseCam, bloom: 1, bloomIntensity: 0.09 },
        undefined,
        undefined,
        1280,
        720,
        1,
        1,
      ) as { bloom?: { enabled: boolean; intensity: number; threshold: number } };
      expect(enabled.bloom).toEqual({ enabled: true, intensity: 0.09, threshold: -1, radius: 0 });
    } finally {
      warn.mockRestore();
    }
  });
});
