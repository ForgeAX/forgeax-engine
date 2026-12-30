import { extractProjectionNearFar } from '@forgeax/engine-shader/feature-hzb';
import {
  SCENE_VELOCITY_INSTANCED_WGSL,
  SCENE_VELOCITY_MASKED_WGSL,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
} from '@forgeax/engine-shader/feature-scene-velocity';
import {
  type KernelCullParams,
  type KernelStandardCameraInput,
  type KernelStandardPipelineFrame,
  resolveRoundedScaledExtent,
  runStandardFrameCulls,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import type { KernelOwnedAssetApi, KernelShaderProgramDesc } from '../contract.js';
import { ok } from '../errors.js';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  applyKernelPreViewTranslation,
  buildKernelCameraOptics,
  cameraTemporalUpscalerPreset,
  KernelRenderFeatureSuite,
  KernelStableViewOrigin,
} from '../index.js';
import {
  createSceneVelocityKernelFeature,
  SCENE_VELOCITY_EXTRA_KEY,
} from '../pipeline/features/scene-velocity-feature.js';
import {
  commitTemporalViewHistory,
  createTaaKernelFeature,
  createTemporalViewHistorySnapshot,
  deriveTemporalViewEvaluationInput,
  evaluateTemporalViewResetReason,
  linearizeReverseZDepth,
  type TemporalViewEvaluationInput,
} from '../pipeline/features/taa-feature.js';
import {
  applyTemporalUpscalerJitterToCamera,
  createTemporalUpscalerCameraJitterScratch,
  createTemporalUpscalerKernelFeature,
  supportsTemporalUpscalerCapabilities,
  supportsTemporalUpscalerRaster,
  TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE,
  temporalMaterialTextureMipBias,
  usesTemporalUpscalerCompute,
} from '../pipeline/features/temporal-upscaler-feature.js';

interface RecordedBindingEntry {
  readonly slot: number;
  readonly kind: string;
  readonly id?: number;
  readonly offset?: number;
  readonly size?: number;
}

function createRecordingAssets() {
  let nextId = 1;
  const registeredShaders = new Map<number, KernelShaderProgramDesc>();
  const createdBuffers = new Map<number, { size: number; usage: number; label?: string }>();
  const bufferWrites: { id: number; offset: number; bytes: Uint8Array }[] = [];
  const bindingSets = new Map<number, RecordedBindingEntry[]>();

  const assets = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'registerShaderProgram') {
          return (desc: KernelShaderProgramDesc) => {
            const id = nextId++ as ShaderProgramId;
            registeredShaders.set(id, desc);
            return ok(id);
          };
        }
        if (prop === 'createTexture') {
          return () => ok(nextId++ as TextureId);
        }
        if (prop === 'createSampler') {
          return () => ok(nextId++ as SamplerId);
        }
        if (prop === 'createBuffer') {
          return (desc: { size: number; usage: number; label?: string }) => {
            const id = nextId++ as BufferId;
            createdBuffers.set(id, desc);
            return ok(id);
          };
        }
        if (prop === 'writeBuffer') {
          return (id: BufferId, offset: number, data: ArrayBufferView) => {
            const copy = new Uint8Array(data.byteLength);
            copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            bufferWrites.push({ id: id as number, offset, bytes: copy });
            return ok(undefined);
          };
        }
        if (prop === 'createBindingSet') {
          return (entries: RecordedBindingEntry[]) => {
            const id = nextId++;
            bindingSets.set(id, [...entries]);
            return ok(id);
          };
        }
        return () => ok(undefined);
      },
    },
  ) as unknown as KernelOwnedAssetApi;

  return { assets, registeredShaders, createdBuffers, bufferWrites, bindingSets };
}

function makeTargets(
  sceneColor: KernelGraphTextureHandle,
  sceneDepth: KernelGraphTextureHandle,
  outputTarget: KernelGraphTextureHandle,
  extraOpts: {
    resolvedDepth?: KernelGraphTextureHandle;
    sceneScale?: number;
    extras?: Record<string, KernelGraphTextureHandle>;
    extraBuffers?: Record<string, KernelGraphBufferHandle>;
    extraBufferResolvers?: Record<string, () => BufferId>;
  } = {},
): MutableKernelPipelineTargets {
  const targets = createPipelineTargets({ sceneColor, sceneDepth, outputTarget, ...extraOpts });
  for (const [key, handle] of Object.entries(extraOpts.extraBuffers ?? {})) {
    targets.setExtraBuffer(key, handle, extraOpts.extraBufferResolvers?.[key]);
  }
  return targets;
}

function makeIdentityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function makePerspectiveMat4(near = 0.1, far = 100): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1.2;
  m[5] = 1.6;
  // Reverse-Z perspective matrix entries
  if (Number.isFinite(far)) {
    m[10] = near / (far - near);
    m[14] = (far * near) / (far - near);
  } else {
    m[10] = 0;
    m[14] = near;
  }
  m[11] = -1;
  return m;
}

function makeBaseCamera(
  overrides: Partial<KernelStandardCameraInput> = {},
): KernelStandardCameraInput {
  const view = makeIdentityMat4();
  const proj = makePerspectiveMat4(0.1, 100);
  return {
    view,
    proj,
    viewProj: new Float32Array(proj),
    unjitteredViewProj: new Float32Array(proj),
    position: [0, 0, 5],
    near: 0.1,
    far: 100,
    projection: 'perspective',
    ...overrides,
  };
}

/**
 * Pure TypeScript mirror of `fs_scene_velocity` single-varying `clipDelta` reconstruction:
 *   `currClip = vec4(currNdcXY * currW, currZ * currW, currW)`
 *   `prevClip = currClip - clipDelta`
 *   `deltaUv  = (prevNdc.xy - currNdc.xy) * vec2(0.5, -0.5)`
 */
function reconstructVelocityFromClipDelta(
  currClip: readonly [number, number, number, number],
  prevClip: readonly [number, number, number, number],
  jitterNdc: readonly [number, number],
): readonly [number, number] {
  const clipDelta: readonly [number, number, number, number] = [
    currClip[0] - prevClip[0],
    currClip[1] - prevClip[1],
    currClip[2] - prevClip[2],
    currClip[3] - prevClip[3],
  ];
  const invCurrW = 1 / currClip[3];
  const currNdcX = currClip[0] * invCurrW;
  const currNdcY = currClip[1] * invCurrW;
  const currNdcZ = currClip[2] * invCurrW;
  const unjitCurrX = currNdcX - jitterNdc[0];
  const unjitCurrY = currNdcY - jitterNdc[1];
  const currW = currClip[3];
  const reconCurrClip: readonly [number, number, number, number] = [
    unjitCurrX * currW,
    unjitCurrY * currW,
    currNdcZ * currW,
    currW,
  ];
  const reconPrevClip: readonly [number, number, number, number] = [
    reconCurrClip[0] - clipDelta[0],
    reconCurrClip[1] - clipDelta[1],
    reconCurrClip[2] - clipDelta[2],
    reconCurrClip[3] - clipDelta[3],
  ];
  const invPrevW = 1 / reconPrevClip[3];
  const prevNdcX = reconPrevClip[0] * invPrevW;
  const prevNdcY = reconPrevClip[1] * invPrevW;
  return [(prevNdcX - unjitCurrX) * 0.5, (prevNdcY - unjitCurrY) * -0.5];
}

describe('Single-varying clipDelta scene velocity (V2P-P0-3, VTX-P0-5)', () => {
  it('emits @invariant position and single @location(0) clipDelta varying across all velocity shader variants', () => {
    const variants = [
      { name: 'rigid', wgsl: SCENE_VELOCITY_WRITER_WGSL },
      { name: 'instanced', wgsl: SCENE_VELOCITY_INSTANCED_WGSL },
      { name: 'skinned-storage', wgsl: SCENE_VELOCITY_SKINNED_WGSL },
      { name: 'skinned-uniform', wgsl: SCENE_VELOCITY_SKINNED_UNIFORM_WGSL },
      { name: 'masked', wgsl: SCENE_VELOCITY_MASKED_WGSL },
    ];
    for (const v of variants) {
      expect(v.wgsl, `${v.name} missing @invariant`).toContain('@builtin(position) @invariant');
      expect(v.wgsl, `${v.name} missing single clipDelta varying`).toContain(
        '@location(0) clipDelta : vec4<f32>',
      );
      expect(v.wgsl, `${v.name} must not output legacy 2-varying currClip/prevClip`).not.toContain(
        '@location(0) currClip',
      );
      expect(v.wgsl, `${v.name} must not output legacy prevClip varying`).not.toContain(
        '@location(1) prevClip',
      );
    }

    expect(SCENE_VELOCITY_INSTANCED_WGSL).toContain('@location(1) currInst0');
    expect(SCENE_VELOCITY_INSTANCED_WGSL).toContain('@location(5) prevInst0');
    expect(SCENE_VELOCITY_SKINNED_WGSL).toContain('var<storage, read> u_curr_joints');
    expect(SCENE_VELOCITY_SKINNED_WGSL).toContain('var<storage, read> u_prev_joints');
    expect(SCENE_VELOCITY_SKINNED_UNIFORM_WGSL).toContain(
      'var<uniform> u_curr_joints : array<mat4x4<f32>, 255>',
    );
    expect(SCENE_VELOCITY_SKINNED_UNIFORM_WGSL).toContain(
      'var<uniform> u_prev_joints : array<mat4x4<f32>, 255>',
    );
    expect(SCENE_VELOCITY_SKINNED_UNIFORM_WGSL).toContain('min(u32(max(raw, 0.0) + 0.5), 254u)');
    for (const source of [
      SCENE_VELOCITY_WRITER_WGSL,
      SCENE_VELOCITY_INSTANCED_WGSL,
      SCENE_VELOCITY_MASKED_WGSL,
    ]) {
      expect(source).not.toContain('skinBase :');
    }
    expect(SCENE_VELOCITY_SKINNED_WGSL).toContain('skinBase : vec4<f32>');
    expect(SCENE_VELOCITY_MASKED_WGSL).toContain('fn fs_scene_depth_masked');
    expect(SCENE_VELOCITY_MASKED_WGSL).toContain('fn fs_scene_velocity_masked');
    expect(SCENE_VELOCITY_MASKED_WGSL).toContain('discard;');
  });

  it('produces bit-exact 0.0 velocity for stationary geometry and non-zero delta for moving geometry', () => {
    const stationary = reconstructVelocityFromClipDelta(
      [1.234567, -0.876543, 0.42, 7.25],
      [1.234567, -0.876543, 0.42, 7.25],
      [0.00125, -0.00215],
    );
    expect(Math.abs(stationary[0])).toBe(0);
    expect(Math.abs(stationary[1])).toBe(0);

    const moving = reconstructVelocityFromClipDelta(
      [1.5, 0.5, 0.4, 5.0],
      [1.0, 0.25, 0.4, 5.0],
      [0, 0],
    );
    expect(moving[0]).toBeCloseTo(-0.05, 6);
    expect(moving[1]).toBeCloseTo(0.025, 6);
  });

  it('tests stationary cluster reentry against depth without restoring its velocity history', () => {
    const { assets } = createRecordingAssets();
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    const model = makeIdentityMat4();
    const items = Array.from({ length: 6 }, (_, objectId) => ({
      objectId,
      vertexBuf: 10 as BufferId,
      vertexCount: 3,
      indexBuf: undefined,
      indexCount: 3,
      isUint32: true,
      currModel: model,
      prevModel: model,
      writeVelocity: objectId === 2,
      motionValid: objectId !== 3,
      reactive: objectId === 4 ? 1 : 0,
      hasPixelAnimation: objectId === 5,
    }));
    vel.setDraws(items);
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sc = builder.createTexture('color', { format: 'rgba16float' }).unwrap();
    const sd = builder.createTexture('depth', { format: 'depth32float' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    const targets = makeTargets(sc, sd, out, { extras: { 'cluster-lod-occlusion-depth': sd } });
    vel.feature.install(builder, targets).unwrap();
    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const candidates: number[][] = [];
    const frame = {
      width: 64,
      height: 64,
      compositeOnly: false,
      camera: makeBaseCamera(),
      clusterLodMainPlan: {
        active: true,
        draws: items.map(({ objectId }) => ({
          objectId,
          cutChanged: objectId !== 0,
          selectedIndexBuffer: 11,
          fallbackIndexBuffer: 12,
          drawPairBuffer: 13,
          selectedDrawByteOffset: objectId * 40,
          fallbackDrawByteOffset: objectId * 40 + 20,
        })),
        occlusion: {
          prepare(...args: unknown[]) {
            const rows = args[4] as { item: (typeof items)[number] }[];
            for (const { item } of rows) {
              candidates.push([
                item.objectId,
                Number(item.motionValid),
                Number(item.writeVelocity),
              ]);
            }
          },
          main() {},
        },
      },
    } as unknown as KernelStandardPipelineFrame;
    compiled.record(new FrameRecorder(), frame);
    expect(candidates).toEqual([
      [0, 1, 0],
      [1, 0, 1],
    ]);
    vel.dispose();
  });

  it('uses the retained member cut, skips a frustum reject and draws only the unsupported member directly', () => {
    const { assets } = createRecordingAssets();
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    const model = makeIdentityMat4();
    vel.setDraws(
      [51, 17, 8].map((objectId) => ({
        objectId,
        vertexBuf: 10 as BufferId,
        vertexCount: 12,
        indexBuf: 9 as BufferId,
        indexCount: objectId * 3,
        isUint32: true,
        currModel: model,
        prevModel: model,
        writeVelocity: false,
        motionValid: true,
        reactive: 0,
      })),
    );
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder.createTexture('color', { format: 'rgba16float' }).unwrap();
    const depth = builder.createTexture('depth', { format: 'depth32float' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    vel.feature.install(builder, makeTargets(color, depth, out)).unwrap();
    const graph = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const recorder = new FrameRecorder();
    const direct = vi.spyOn(recorder, 'rhiDrawIndexed');
    const indirect = vi.spyOn(recorder, 'rhiDrawIndirect');
    graph.record(recorder, {
      width: 64,
      height: 64,
      compositeOnly: false,
      camera: makeBaseCamera(),
      clusterLodMainPlan: {
        active: true,
        frustumCulledObjectIds: [17],
        draws: [
          {
            objectId: 51,
            cutChanged: false,
            selectedIndexBuffer: 11,
            fallbackIndexBuffer: 12,
            drawPairBuffer: 13,
            selectedDrawByteOffset: 80,
            fallbackDrawByteOffset: 100,
          },
        ],
      },
    } as unknown as KernelStandardPipelineFrame);
    expect(direct.mock.calls.map(([count]) => count)).toEqual([24]);
    expect(indirect.mock.calls).toEqual([
      [13, 80, true],
      [13, 100, true],
    ]);
    vel.dispose();
  });

  it('lazily compiles instanced, skinned (storage vs WebGL2 uniform), and masked shaders on demand', () => {
    const runWithCompute = (supportsCompute: boolean) => {
      const { assets, registeredShaders } = createRecordingAssets();
      const vel = createSceneVelocityKernelFeature(assets, { supportsCompute }).unwrap();
      vel.setActive(true);
      vel.setEmitCoverage(false);

      // Initially only base rigid shaders are compiled (no instanced/skinned/masked).
      const initialLabels = [...registeredShaders.values()].map((s) => s.label ?? '');
      expect(initialLabels.some((l) => l.includes('instanced'))).toBe(false);
      expect(initialLabels.some((l) => l.includes('skinned'))).toBe(false);
      expect(initialLabels.some((l) => l.includes('masked'))).toBe(false);

      const ident = makeIdentityMat4();
      vel.setDraws([
        {
          vertexBuf: 10 as BufferId,
          vertexCount: 3,
          indexBuf: undefined,
          indexCount: 0,
          isUint32: false,
          currModel: ident,
          prevModel: ident,
          writeVelocity: true,
          motionValid: true,
          reactive: 0,
          instanceBuf: 11 as BufferId,
          instanceCount: 4,
        },
        {
          vertexBuf: 20 as BufferId,
          vertexCount: 3,
          indexBuf: undefined,
          indexCount: 0,
          isUint32: false,
          currModel: ident,
          prevModel: ident,
          writeVelocity: true,
          motionValid: true,
          reactive: 0,
          currJointsBuf: 21 as BufferId,
          prevJointsBuf: 22 as BufferId,
          jointCount: 16,
        },
        {
          vertexBuf: 30 as BufferId,
          vertexCount: 3,
          indexBuf: undefined,
          indexCount: 0,
          isUint32: false,
          currModel: ident,
          prevModel: ident,
          writeVelocity: true,
          motionValid: true,
          reactive: 0.4,
          alphaCutoff: 0.5,
          alphaTextureId: 31 as TextureId,
          maskedVertexBuf: 32 as BufferId,
        },
      ]);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sc = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sd = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      expect(vel.feature.install(builder, makeTargets(sc, sd, out)).ok).toBe(true);
      const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
      const rec = new FrameRecorder();
      compiled.record(rec, {
        width: 64,
        height: 64,
        compositeOnly: false,
        camera: makeBaseCamera(),
      } as unknown as KernelStandardPipelineFrame);

      const labels = [...registeredShaders.values()].map((s) => s.label ?? '');
      const skinnedShader = [...registeredShaders.values()].find((s) =>
        (s.label ?? '').includes('skinned'),
      );
      vel.dispose();
      return { labels, skinnedShader };
    };

    const webgpu = runWithCompute(true);
    expect(webgpu.labels.some((l) => l.includes('instanced'))).toBe(true);
    expect(webgpu.labels.some((l) => l.includes('masked'))).toBe(true);
    expect(webgpu.skinnedShader?.code).toContain('var<storage, read> u_curr_joints');

    const webgl2 = runWithCompute(false);
    expect(webgl2.skinnedShader?.code).toContain(
      'var<uniform> u_curr_joints : array<mat4x4<f32>, 255>',
    );
  });

  it('matches depthTarget.format instead of hardcoding depth32float on non-depth32float targets', () => {
    const { assets, registeredShaders } = createRecordingAssets();
    const vel = createSceneVelocityKernelFeature(assets, { supportsCompute: true }).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    const ident = makeIdentityMat4();
    vel.setDraws([
      {
        vertexBuf: 10 as BufferId,
        vertexCount: 3,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: ident,
        prevModel: ident,
        writeVelocity: true,
        motionValid: true,
        reactive: 0,
      },
    ]);
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sc = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
    const sd = builder.createTexture('scene-depth', { format: 'depth24plus-stencil8' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    expect(vel.feature.install(builder, makeTargets(sc, sd, out)).ok).toBe(true);
    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const rec = new FrameRecorder();
    compiled.record(rec, {
      width: 64,
      height: 64,
      compositeOnly: false,
      camera: makeBaseCamera(),
    } as unknown as KernelStandardPipelineFrame);
    expect(
      [...registeredShaders.values()].some(
        (s) => s.depthStencil?.format === 'depth24plus-stencil8',
      ),
    ).toBe(true);
    vel.dispose();
  });
});

describe('TemporalUpscaler restoration: copy-buffer AE sync, secondary-reactivity, raster caps, zero-alloc jitter & mip bias', () => {
  it('keeps culling finite on a jittered infinite reverse-Z view and cuts old depth history', () => {
    const fields = {
      fov: Math.PI / 3,
      aspect: 16 / 9,
      near: 0.1,
      far: 50_000,
      left: -1,
      right: 1,
      bottom: -1,
      top: 1,
      isOrtho: false,
    };
    const ordinary = buildKernelCameraOptics(fields, 16 / 9);
    const optics = buildKernelCameraOptics({ ...fields, infiniteFarPlane: true }, 16 / 9);
    expect(optics.far).toBe(50_000);
    expect(optics.proj[10]).toBe(0);
    expect(optics.proj[14]).toBe(Math.fround(fields.near));
    const tilted = applyTemporalUpscalerJitterToCamera(
      makeBaseCamera({ ...optics, viewProj: optics.proj }),
      5,
      1287,
      724,
      0.67,
      true,
      createTemporalUpscalerCameraJitterScratch(),
    );
    expect(tilted.proj?.[10]).toBe(0);
    expect(tilted.unjitteredViewProj).toEqual(optics.proj);
    expect(extractProjectionNearFar(tilted).isInfiniteFar).toBe(true);
    const culls: KernelCullParams[] = [];
    runStandardFrameCulls(culls, true, false, 0, [], [], new Uint32Array(), tilted).unwrap();
    const cull = culls[0]?.viewProj;
    expect(cull?.[10]).toBeCloseTo(ordinary.proj[10] ?? 0, 10);
    expect(cull?.[14]).toBeCloseTo(ordinary.proj[14] ?? 0, 6);
    expect(cull?.[8]).toBe(tilted.viewProj[8]);
    expect(tilted.viewProj[10]).toBe(0);
    const temporal = (camera: KernelStandardCameraInput) =>
      deriveTemporalViewEvaluationInput({ camera } as KernelStandardPipelineFrame, 1920, 1080);
    const history = createTemporalViewHistorySnapshot();
    commitTemporalViewHistory(
      history,
      temporal(tilted),
      tilted.unjitteredViewProj ?? tilted.viewProj,
    );
    expect(evaluateTemporalViewResetReason(temporal(tilted), history)).toBeUndefined();
    const finite = makeBaseCamera({ ...ordinary, viewProj: ordinary.proj });
    expect(evaluateTemporalViewResetReason(temporal(finite), history)).toBe(
      'projection-range-changed',
    );
    expect(resolveRoundedScaledExtent(0.67, 1920, 1080, true)).toEqual([1287, 724]);
    const ortho = buildKernelCameraOptics(
      { ...fields, isOrtho: true, infiniteFarPlane: true },
      16 / 9,
    );
    expect(ortho.proj[15]).toBe(1);
    expect(ortho.proj[10]).toBeGreaterThan(0);
  });

  it.each([
    true,
    false,
  ])('changes TemporalUpscaler pass topology and restores host overrides, compute=%s', (supportsCompute) => {
    const { assets } = createRecordingAssets();
    const invalidate = vi.fn();
    const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
      supportsCompute,
      rgba16floatRenderable: true,
      maxColorAttachments: 4,
      maxColorAttachmentBytesPerSample: TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE,
      historyUpdateQuality: 'medium',
      rejectionAntiAliasingQuality: 0,
      reprojectionField: false,
      onGraphInvalidate: invalidate,
    }).unwrap();
    expect(() => cameraTemporalUpscalerPreset(1.5)).toThrow('temporalUpscalerQuality');
    expect(() => cameraTemporalUpscalerPreset(4)).toThrow('temporalUpscalerQuality');
    for (const [quality, update, iterations, flickering, field, resurrection] of [
      [0, 'low', 0, false, false, false],
      [1, 'medium', 3, false, false, true],
      [2, 'high', 3, true, true, true],
      [-1, 'medium', 0, true, false, true],
    ] as const) {
      const preset = cameraTemporalUpscalerPreset(quality);
      temporalUpscaler.setCameraQuality(preset);
      invalidate.mockClear();
      temporalUpscaler.setCameraQuality(preset);
      expect(invalidate).not.toHaveBeenCalled();
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const color = builder.createTexture('scene', { format: 'rgba16float' }).unwrap();
      const depth = builder.createTexture('depth', { format: 'depth32float' }).unwrap();
      const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      builder
        .addRasterPass('opaque', {
          colorAttachments: [{ target: color, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const targets = makeTargets(color, depth, out);
      temporalUpscaler.opaqueFeature.install(builder, targets).unwrap();
      temporalUpscaler.feature.install(builder, targets).unwrap();
      const graph = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
      const passes = graph.passes.map((pass) => pass.name);
      expect(passes.includes('temporal-upscaler-moire-history')).toBe(flickering);
      expect(passes.includes('temporal-upscaler-resurrection-store-guide')).toBe(resurrection);
      expect(graph.resources.some((r) => r.name === 'temporal-upscaler-opaque-guide')).toBe(
        flickering,
      );
      expect(temporalUpscaler.inspectHistoryBudget().moireHistoryBytes > 0).toBe(flickering);
      expect(temporalUpscaler.inspectResurrection().enabled).toBe(resurrection);
      expect(temporalUpscaler.getReprojectionField()).toBe(field);
      expect(temporalUpscaler.getHistoryUpdateQuality()).toBe(update);
      expect(temporalUpscaler.getEffectiveSpatialAaIterations()).toBe(iterations);
    }
    temporalUpscaler.dispose();
  });

  it('syncs auto-exposure-candidate via addCopyBufferPass on BOTH compute and WebGL2 raster paths with zero compute sync shaders', () => {
    for (const supportsCompute of [true, false]) {
      const { assets, registeredShaders } = createRecordingAssets();
      const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
        supportsCompute,
        rgba16floatRenderable: true,
        maxColorAttachments: 4,
        maxColorAttachmentBytesPerSample: TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE,
      }).unwrap();

      const shaderLabels = [...registeredShaders.values()].map((s) => s.label ?? '');
      expect(shaderLabels.some((l) => l.includes('syncOpaqueExposure'))).toBe(false);
      expect(shaderLabels.some((l) => l.includes('syncTemporalUpscalerExposure'))).toBe(false);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sceneDepth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      builder
        .addRasterPass('opaque-scene', {
          colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const aeCandidateBuf = builder
        .importBuffer('auto-exposure-candidate', () => 99 as BufferId)
        .unwrap();
      const targets = makeTargets(sceneColor, sceneDepth, outputTarget, {
        extraBuffers: { 'auto-exposure-candidate': aeCandidateBuf },
        extraBufferResolvers: { 'auto-exposure-candidate': () => 99 as BufferId },
      });

      expect(temporalUpscaler.opaqueFeature.install(builder, targets).ok).toBe(true);
      expect(temporalUpscaler.feature.install(builder, targets).ok).toBe(true);
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();

      const copyPasses = info.passes.filter((p) => p.kind === 'copy-buffer').map((p) => p.name);
      expect(copyPasses).toContain('temporal-upscaler-opaque-exposure-sync');
      expect(copyPasses).toContain('temporal-upscaler-exposure-sync-current');
      expect(copyPasses).toContain('temporal-upscaler-exposure-history-shift');
      expect(temporalUpscaler.opaqueFeature.after).toContain('baked-field');
      expect(temporalUpscaler.opaqueFeature.before).toContain('kernel.volumetric-fog');
      temporalUpscaler.dispose();
    }
  });

  it('binds secondary-reactivity directly into temporal-upscaler-reconstruct without duplicate post-reject translucent-response and composes translucency pre-rejection', () => {
    for (const extraKey of ['secondary-reactivity', 'ssrSecondaryReactivity']) {
      const { assets, registeredShaders } = createRecordingAssets();
      const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
        supportsCompute: true,
      }).unwrap();

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sceneDepth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      builder
        .addRasterPass('opaque-scene', {
          colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const secTex = builder
        .importTexture('sec-react-src', { format: 'r8unorm' }, () => 77 as TextureId)
        .unwrap();
      const sepTransTex = builder
        .importTexture('sep-trans-src', { format: 'rgba16float' }, () => 78 as TextureId)
        .unwrap();
      const targets = makeTargets(sceneColor, sceneDepth, outputTarget, {
        extras: { [extraKey]: secTex, temporalUpscalerSeparateTranslucency: sepTransTex },
      });

      expect(temporalUpscaler.opaqueFeature.install(builder, targets).ok).toBe(true);
      expect(temporalUpscaler.feature.install(builder, targets).ok).toBe(true);
      const info = builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();

      const secResource = info.resources.find((r) => r.name === 'sec-react-src');
      const sepTransResource = info.resources.find((r) => r.name === 'sep-trans-src');
      const retiredPostPass = info.passes.find(
        (p) => p.name === 'temporal-upscaler-translucent-response',
      );
      const composePass = info.passes.find(
        (p) => p.name === 'temporal-upscaler-compose-translucency',
      );
      const rejectPass = info.passes.find((p) => p.name === 'temporal-upscaler-reject');
      const reconPass = info.passes.find((p) => p.name === 'temporal-upscaler-reconstruct');
      expect(retiredPostPass).toBeUndefined();
      expect(composePass).toBeDefined();
      expect(rejectPass).toBeDefined();
      expect(reconPass).toBeDefined();
      expect((composePass?.index ?? 999) < (rejectPass?.index ?? 0)).toBe(true);
      expect(secResource).toBeDefined();
      expect(sepTransResource).toBeDefined();
      expect(secResource?.lastPass).toBeGreaterThanOrEqual(reconPass?.index ?? 999);
      expect(sepTransResource?.firstPass).toBeLessThanOrEqual(composePass?.index ?? -1);
      const reconShader = [...registeredShaders.values()].find((s) =>
        (s.label ?? '').includes('reconstructFull'),
      );
      expect(reconShader?.code).toContain('var secondary: texture_2d<f32>');
      temporalUpscaler.dispose();
    }
  });

  it('gates TemporalUpscaler raster fallback cleanly with supportsTemporalUpscalerRaster and refuses constrained WebGL2 adapters', () => {
    expect(
      supportsTemporalUpscalerRaster({
        rgba16floatRenderable: true,
        maxColorAttachments: 4,
        maxColorAttachmentBytesPerSample: 32,
      }),
    ).toBe(true);
    expect(
      supportsTemporalUpscalerRaster({
        rgba16floatRenderable: false,
        maxColorAttachments: 8,
        maxColorAttachmentBytesPerSample: 64,
      }),
    ).toBe(false);
    expect(
      supportsTemporalUpscalerRaster({
        rgba16floatRenderable: true,
        maxColorAttachments: 3,
        maxColorAttachmentBytesPerSample: 64,
      }),
    ).toBe(false);
    expect(
      supportsTemporalUpscalerRaster({
        rgba16floatRenderable: true,
        maxColorAttachments: 4,
        maxColorAttachmentBytesPerSample: 16,
      }),
    ).toBe(false);

    expect(usesTemporalUpscalerCompute({ compute: true, storageTexture: true })).toBe(true);
    expect(usesTemporalUpscalerCompute({ compute: true, storageTexture: false })).toBe(false);
    expect(
      supportsTemporalUpscalerCapabilities({
        compute: false,
        storageTexture: false,
        rgba16floatRenderable: true,
        maxColorAttachments: 4,
        maxColorAttachmentBytesPerSample: 32,
      }),
    ).toBe(true);

    const { assets, registeredShaders } = createRecordingAssets();
    const res = createTemporalUpscalerKernelFeature(assets, {
      supportsCompute: false,
      rgba16floatRenderable: true,
      maxColorAttachments: 3,
      maxColorAttachmentBytesPerSample: 32,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('kernel-capability-unsupported');
    }
    expect(registeredShaders.size).toBe(0);
  });

  it('publishes the effective TemporalUpscaler view bias without leaking it to TAA or overriding the camera', () => {
    const suite = new KernelRenderFeatureSuite(
      { listFeatures: () => [{ name: 'kernel.taa', enabled: true }] } as never,
      {} as never,
      {} as never,
      'rgba16float',
      'rgba8unorm',
    );
    const cam = makeBaseCamera();
    const prepare = (
      temporalUpscalerActive: boolean,
      width: number,
      renderScale: number,
      camera = cam,
      fixedSceneScale = false,
    ) =>
      suite.applyTemporalAndDof({
        cam: camera,
        viewCam: camera,
        width,
        height: 1080,
        renderScale,
        fixedSceneScale,
        temporalUpscalerActive,
        visActive: false,
        isComp: false,
        temporalJitterFrame: 2,
      });
    expect(prepare(true, 3840, 0.5).surfaceMipBias).toBe(-1.296875);
    expect(cam.surfaceMipBias).toBeUndefined();
    expect(prepare(true, 3840, 1).surfaceMipBias).toBe(-0.296875);
    expect(prepare(true, 100, 0.5).surfaceMipBias).toBe(temporalMaterialTextureMipBias(48 / 100));
    expect(prepare(true, 3840, 0.504).surfaceMipBias).toBe(-1.296875);
    expect(prepare(true, 100, 0.5, cam, true).surfaceMipBias).toBe(-1.296875);
    for (const surfaceMipBias of [0, 0.25]) {
      expect(prepare(true, 3840, 0.5, makeBaseCamera({ surfaceMipBias })).surfaceMipBias).toBe(
        surfaceMipBias,
      );
    }
    suite.taaFeatureActive = true;
    expect(prepare(false, 3840, 0.5).surfaceMipBias).toBeUndefined();
    suite.taaFeatureActive = false;
    expect(prepare(false, 3840, 0.5)).toBe(cam);
  });

  it('keeps applyTemporalUpscalerJitterToCamera strictly zero-allocation across frames and computes exact temporal mip bias', () => {
    const cam = makeBaseCamera();
    const origViewProj = new Float32Array(cam.viewProj);
    const scratch = createTemporalUpscalerCameraJitterScratch();

    const first = applyTemporalUpscalerJitterToCamera(cam, 0, 1280, 720, 0.75, false, scratch);
    const firstProjRef = first.proj;
    const firstVpRef = first.viewProj;
    const firstUnjitRef = first.unjitteredViewProj;
    const firstJitterRef = first.jitterNdc;
    const firstJx = first.jitterNdc?.[0] ?? 0;

    for (let f = 1; f < 16; f++) {
      const next = applyTemporalUpscalerJitterToCamera(cam, f, 1280, 720, 0.75, false, scratch);
      expect(next).toBe(first);
      expect(next.proj).toBe(firstProjRef);
      expect(next.viewProj).toBe(firstVpRef);
      expect(next.unjitteredViewProj).toBe(firstUnjitRef);
      expect(next.jitterNdc).toBe(firstJitterRef);
      expect(next.unjitteredViewProj?.[0]).toBeCloseTo(origViewProj[0] ?? 0, 6);
    }
    expect(first.jitterNdc?.[0]).not.toBeCloseTo(firstJx, 6);

    // Default internal scratch also reuses object identity when `out` is omitted.
    const defaultA = applyTemporalUpscalerJitterToCamera(cam, 0, 1280, 720, 1.0);
    const defaultB = applyTemporalUpscalerJitterToCamera(cam, 1, 1280, 720, 1.0);
    expect(defaultB).toBe(defaultA);
    expect(defaultB.viewProj).toBe(defaultA.viewProj);

    // Authoritative temporal mip bias values from 9f09ae2490~1:temporal/view.ts:53-58.
    expect(temporalMaterialTextureMipBias(1.0)).toBeCloseTo(-0.296875, 6);
    expect(temporalMaterialTextureMipBias(0.5)).toBeCloseTo(-1.296875, 6);
    expect(Number.isFinite(temporalMaterialTextureMipBias(0))).toBe(true);
  });
});

describe('TAA restoration: lazy MSAA shader, resolvedDepth sampleCount, secondary-reactivity & reset reasons', () => {
  it('lazily compiles MSAA resolve shader ONLY when selected depthTex actually has sampleCount > 1', () => {
    const { assets, registeredShaders } = createRecordingAssets();
    const taa = createTaaKernelFeature(assets).unwrap();

    // Creation must NEVER eagerly compile texture_depth_multisampled_2d (WebGL2 safety).
    expect(
      [...registeredShaders.values()].some((s) => s.code.includes('texture_depth_multisampled_2d')),
    ).toBe(false);

    // Case 1: MSAA sceneColor/sceneDepth (4x), BUT resolvedDepth (1x) is present -> STILL 1x shader!
    const b1 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color1 = b1.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
    const depthMsaa = b1
      .createTexture('scene-depth-4x', { format: 'depth32float', sampleCount: 4 })
      .unwrap();
    const depthResolved = b1
      .createTexture('resolved-depth-1x', { format: 'depth32float', sampleCount: 1 })
      .unwrap();
    const msaaColor = b1
      .createTexture('msaa-color', { format: 'rgba16float', sampleCount: 4 })
      .unwrap();
    const out1 = b1.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    b1.addRasterPass('opaque', {
      colorAttachments: [{ target: color1, loadOp: 'clear', storeOp: 'store' }],
      depthAttachment: { target: depthResolved, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
      encode() {},
    }).unwrap();
    expect(
      taa.feature.install(
        b1,
        makeTargets(color1, depthMsaa, out1, {
          resolvedDepth: depthResolved,
          extras: { msaaColor },
        }),
      ).ok,
    ).toBe(true);
    expect(
      [...registeredShaders.values()].some((s) => s.code.includes('texture_depth_multisampled_2d')),
    ).toBe(false);

    // Case 2: No resolvedDepth and sceneDepth actually has sampleCount === 4 -> lazily compiles MSAA shader!
    const b2 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color2 = b2.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
    const depth4x = b2
      .createTexture('scene-depth-4x', { format: 'depth32float', sampleCount: 4 })
      .unwrap();
    const out2 = b2.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    b2.addRasterPass('opaque', {
      colorAttachments: [{ target: color2, loadOp: 'clear', storeOp: 'store' }],
      depthAttachment: { target: depth4x, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
      encode() {},
    }).unwrap();
    expect(taa.feature.install(b2, makeTargets(color2, depth4x, out2)).ok).toBe(true);
    expect(
      [...registeredShaders.values()].some((s) => s.code.includes('texture_depth_multisampled_2d')),
    ).toBe(true);

    taa.dispose();
  });

  it('binds secondary-reactivity and sets velParamsU32[4] = 1 in velocity TAA resolve', () => {
    for (const extraKey of ['secondary-reactivity', 'ssrSecondaryReactivity', undefined]) {
      const { assets } = createRecordingAssets();
      const velBytes = new Uint8Array(1408);
      const taa = createTaaKernelFeature(assets, {
        sceneVelocityProvider: () => ({
          getVelocityViewBytes: () => velBytes,
          isHistoryValid: () => true,
        }),
      }).unwrap();

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sc = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sd = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      const velTex = builder
        .importTexture('scene-vel', { format: 'rg32uint' }, () => 50 as TextureId)
        .unwrap();
      const extras: Record<string, KernelGraphTextureHandle> = {
        [SCENE_VELOCITY_EXTRA_KEY]: velTex,
      };
      if (extraKey !== undefined) {
        extras[extraKey] = builder
          .importTexture('sec-react', { format: 'r8unorm' }, () => 88 as TextureId)
          .unwrap();
      }
      builder
        .addRasterPass('opaque', {
          colorAttachments: [{ target: sc, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sd, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      expect(taa.feature.install(builder, makeTargets(sc, sd, out, { extras })).ok).toBe(true);
      const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
      const info = compiled.inspect();
      const pass = info.passes.find((p) => p.name === 'taa-resolve');
      expect(pass).toBeDefined();
      const secRes = info.resources.find((r) => r.name === 'sec-react');
      if (extraKey !== undefined) {
        expect(secRes).toBeDefined();
        expect(secRes?.firstPass).toBeLessThanOrEqual(pass?.index ?? -1);
        expect(secRes?.lastPass).toBeGreaterThanOrEqual(pass?.index ?? 999);
      } else {
        expect(secRes).toBeUndefined();
      }

      // Execute a frame and inspect the recorded FrameRecorder uniform payload for velParamsU32[4].
      const rec = new FrameRecorder();
      compiled.record(rec, {
        width: 64,
        height: 64,
        compositeOnly: false,
        camera: makeBaseCamera(),
      } as unknown as KernelStandardPipelineFrame);
      const uniformBytes = rec.uniformDataSlice;
      // TAA velocity pass writes `velParamsBytes` (48B) first at offset 0, then `velView`.
      const velParamsU32 = new Uint32Array(uniformBytes.buffer, uniformBytes.byteOffset, 12);
      expect(velParamsU32[4]).toBe(extraKey !== undefined ? 1 : 0);
      taa.dispose();
    }
  });

  it('triggers every TemporalViewResetReason and linearizes finite + infinite Reverse-Z depth cleanly', () => {
    const history = createTemporalViewHistorySnapshot();
    const vpA = makePerspectiveMat4(0.1, 100);
    const vpB = makePerspectiveMat4(0.1, 100);
    vpB[12] = 0.05;

    const baseInput: TemporalViewEvaluationInput = {
      width: 1280,
      height: 720,
      projection: 'perspective',
      near: 0.1,
      far: 100,
      viewId: 'cam-main',
      historyVersion: 1,
      discontinuity: false,
    };

    expect(evaluateTemporalViewResetReason(baseInput, history)).toBe('first-frame');
    commitTemporalViewHistory(history, baseInput, vpA);
    expect(evaluateTemporalViewResetReason(baseInput, history)).toBeUndefined();
    expect(history.prevUnjitteredViewProj[12]).toBe(0);

    expect(evaluateTemporalViewResetReason({ ...baseInput, viewId: 'cam-cutscene' }, history)).toBe(
      'camera-switch',
    );
    expect(evaluateTemporalViewResetReason({ ...baseInput, historyVersion: 2 }, history)).toBe(
      'history-version-changed',
    );
    expect(
      evaluateTemporalViewResetReason({ ...baseInput, projection: 'orthographic' }, history),
    ).toBe('projection-kind-changed');
    expect(evaluateTemporalViewResetReason({ ...baseInput, near: 0.5 }, history)).toBe(
      'projection-range-changed',
    );
    expect(evaluateTemporalViewResetReason({ ...baseInput, far: 500 }, history)).toBe(
      'projection-range-changed',
    );
    expect(evaluateTemporalViewResetReason({ ...baseInput, width: 1920 }, history)).toBe(
      'extent-changed',
    );
    expect(evaluateTemporalViewResetReason({ ...baseInput, discontinuity: true }, history)).toBe(
      'discontinuity',
    );

    // Committing updates prevUnjitteredViewProj cleanly.
    commitTemporalViewHistory(history, baseInput, vpB);
    expect(history.prevUnjitteredViewProj[12]).toBeCloseTo(0.05, 6);

    // Infinite and finite Reverse-Z depth linearization must never produce NaN/Infinity.
    expect(linearizeReverseZDepth(1.0, 0.1, 100)).toBeCloseTo(0.1, 6);
    expect(linearizeReverseZDepth(0.0, 0.1, 100)).toBeCloseTo(100, 3);
    expect(linearizeReverseZDepth(1.0, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.1, 6);
    expect(linearizeReverseZDepth(0.5, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.2, 6);
    const farInf = linearizeReverseZDepth(0.0, 0.1, Number.POSITIVE_INFINITY);
    expect(Number.isFinite(farInf)).toBe(true);
    expect(farInf).toBeGreaterThan(1000);
  });

  it('reports live TemporalViewResetReason on TaaKernelFeatureHandle and skips history commit on skipTemporal', () => {
    const { assets } = createRecordingAssets();
    const taa = createTaaKernelFeature(assets).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sc = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
    const sd = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    builder
      .addRasterPass('opaque', {
        colorAttachments: [{ target: sc, loadOp: 'clear', storeOp: 'store' }],
        depthAttachment: { target: sd, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode() {},
      })
      .unwrap();
    expect(taa.feature.install(builder, makeTargets(sc, sd, out)).ok).toBe(true);
    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();

    const recordFrame = (cam: KernelStandardCameraInput, width = 64, height = 64) => {
      const rec = new FrameRecorder();
      compiled.record(rec, {
        width,
        height,
        compositeOnly: false,
        camera: cam,
      } as unknown as KernelStandardPipelineFrame);
    };

    recordFrame(makeBaseCamera({ viewHistoryKey: 'cam-a' }));
    expect(taa.getLastResetReason()).toBe('first-frame');

    recordFrame(makeBaseCamera({ viewHistoryKey: 'cam-a' }));
    expect(taa.getLastResetReason()).toBeUndefined();

    recordFrame(makeBaseCamera({ viewHistoryKey: 'cam-b' }));
    expect(taa.getLastResetReason()).toBe('camera-switch');

    recordFrame(makeBaseCamera({ viewHistoryKey: 'cam-b', skipTemporal: true }));
    expect(taa.getLastResetReason()).toBe('discontinuity');

    const origin = new KernelStableViewOrigin();
    const distant = (x: number, skipTemporal = false) => {
      const raw = makeBaseCamera({
        viewHistoryKey: 'cam-b',
        position: [x, 0, 0],
        unjitteredViewProj: undefined,
        skipTemporal,
      });
      const { camera } = applyKernelPreViewTranslation(raw, [], origin);
      recordFrame(applyTemporalUpscalerJitterToCamera(camera, 1, 64, 64, 1, false));
      return taa.getLastResetReason();
    };
    expect(distant(18000)).toBe('history-version-changed');
    expect(distant(18001)).toBeUndefined();
    expect(distant(18001)).toBeUndefined();
    expect(distant(19000, true)).toBe('discontinuity');
    expect(distant(19001)).toBe('history-version-changed');
    expect(distant(19002)).toBeUndefined();
    expect(distant(18001)).toBe('history-version-changed');
    expect(distant(0)).toBe('history-version-changed');
    expect(distant(0)).toBeUndefined();

    taa.dispose();
  });
});
