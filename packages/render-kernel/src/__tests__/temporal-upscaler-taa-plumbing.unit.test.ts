import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  CMD_BEGIN_RENDER_PASS,
  CMD_DRAW_RENDERERS,
  CMD_RHI_DRAW,
  CMD_RHI_SET_VB,
  CMD_SET_SHADER_PIPELINE,
  DRAW_FLAG_SEEDED_DEPTH,
  FrameRecorder,
} from '../command-stream.js';
import type { KernelOwnedAssetApi, KernelShaderProgramDesc } from '../contract.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline, KernelRenderGraphBuilder } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  createSceneVelocityKernelFeature,
  PREPASS_CENTER_DEPTH_EXTRA_KEY,
  PREPASS_DISABLED_EXTRA_KEY,
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  VelocityOutputPass,
} from '../pipeline/features/scene-velocity-feature.js';
import { haltonJitterNdc } from '../pipeline/features/taa-feature.js';
import {
  computeTemporalUpscalerJitter,
  createTemporalUpscalerKernelFeature,
  TEMPORAL_UPSCALER_OPAQUE_GUIDE_EXTRA_KEY,
  TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
} from '../pipeline/features/temporal-upscaler-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';

function createMockAssets() {
  let nextId = 1;
  const events: string[] = [];
  const createdTextures = new Map<number, { label?: string; seeded: boolean }>();
  const registeredShaders = new Map<number, KernelShaderProgramDesc>();
  const assets = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'createTexture') {
          return (desc: { label?: string; width: number; height: number }, init?: Uint8Array) => {
            const id = nextId++ as TextureId;
            events.push(`create:${id}:${desc.width}x${desc.height}`);
            createdTextures.set(id, { label: desc.label, seeded: (init?.byteLength ?? 0) > 0 });
            return ok(id);
          };
        }
        if (prop === 'destroyTexture') {
          return (id: TextureId) => {
            events.push(`destroy:${id}`);
          };
        }
        if (prop === 'registerShaderProgram') {
          return (desc: KernelShaderProgramDesc) => {
            const id = nextId++ as ShaderProgramId;
            registeredShaders.set(id, desc);
            return ok(id);
          };
        }
        if (prop === 'createSampler') {
          return () => ok(nextId++ as SamplerId);
        }
        if (prop === 'createBuffer') {
          return () => ok(nextId++ as BufferId);
        }
        return () => ok(undefined);
      },
    },
  ) as unknown as KernelOwnedAssetApi;
  return { assets, events, createdTextures, registeredShaders };
}

describe('TemporalUpscaler & TAA plumbing fixes (A1–A7)', () => {
  it('TemporalHistoryPool.acquire destroys old textures before allocating replacements (A5)', () => {
    const { assets, events, createdTextures } = createMockAssets();
    const pool = new TemporalHistoryPool(assets);

    const first = pool
      .acquire('temporalUpscaler.color', {
        width: 128,
        height: 128,
        format: 'rgba16float',
        labelPrefix: 'temporal-upscaler-history-color-',
        seedZeros: true,
      })
      .unwrap();
    expect(first.generation).toBe(1);
    expect(createdTextures.get(first.read)?.label).toBe('temporal-upscaler-history-color-a');
    expect(createdTextures.get(first.write)?.label).toBe('temporal-upscaler-history-color-b');
    expect(createdTextures.get(first.read)?.seeded).toBe(true);

    events.length = 0;
    const second = pool
      .acquire('temporalUpscaler.color', {
        width: 256,
        height: 256,
        format: 'rgba16float',
        exactLabel: 'exact-history',
        seedZeros: true,
      })
      .unwrap();
    expect(second.generation).toBe(2);
    expect(second.historyValid).toBe(false);
    expect(createdTextures.get(second.read)?.label).toBe('exact-history');
    expect(createdTextures.get(second.write)?.label).toBe('exact-history');

    // Both old textures MUST be destroyed strictly before either new texture is created.
    expect(events).toEqual([
      `destroy:${first.read}`,
      `destroy:${first.write}`,
      `create:${second.read}:256x256`,
      `create:${second.write}:256x256`,
    ]);
    pool.dispose();
  });

  it('haltonJitterNdc matches WebGPU +Y up NDC sign of computeTemporalUpscalerJitter (A1)', () => {
    const width = 640;
    const height = 360;
    const taaOut: [number, number] = [0, 0];
    const temporalUpscalerOut: [number, number] = [0, 0];
    for (let f = 0; f < 16; f++) {
      haltonJitterNdc(f, width, height, taaOut, 8);
      computeTemporalUpscalerJitter(f, width, height, 1.0, temporalUpscalerOut, undefined, false);
      expect(taaOut[0]).toBeCloseTo(temporalUpscalerOut[0], 7);
      expect(taaOut[1]).toBeCloseTo(temporalUpscalerOut[1], 7);
    }
    // Sample 1: Halton(1, 3) = 1/3 => jyPx = -1/6 => -jyPx * 2 / H = +1 / (3 * H) > 0
    haltonJitterNdc(0, width, height, taaOut, 16);
    expect(taaOut[1]).toBeCloseTo(1 / (3 * height), 7);
    // Sample 2: Halton(2, 3) = 2/3 => jyPx = +1/6 => -jyPx * 2 / H = -1 / (3 * H) < 0
    haltonJitterNdc(1, width, height, taaOut, 16);
    expect(taaOut[1]).toBeCloseTo(-1 / (3 * height), 7);
  });

  it('splits temporal-upscaler-measure-opaque to after-opaque with authoritative ordering and avoids duplicate before-post pass (A4, P-P0-6)', () => {
    const { assets, registeredShaders } = createMockAssets();
    const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
      resurrectionInterval: 17,
    }).unwrap();

    expect(temporalUpscaler.opaqueFeature.stage).toBe('after-opaque');
    expect(temporalUpscaler.opaqueFeature.after).toEqual([
      'baked-field',
      'kernel.subsurface-scatter',
      'dynamic-gi',
      'kernel.atmosphere-sky',
    ]);
    expect(temporalUpscaler.opaqueFeature.before).toEqual([
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky.aerial',
      'kernel.opaque-fog',
      'kernel.volumetric-cloud',
      'kernel.water-advanced',
      'kernel.volumetric-fog',
    ]);
    expect(temporalUpscaler.feature.stage).toBe('before-post');
    // Compute-only exposure sync shaders must not be registered (replaced by addCopyBufferPass).
    const shaderLabels = [...registeredShaders.values()].map((d) => d.label ?? '');
    expect(shaderLabels.some((l) => l.includes('syncOpaqueExposure'))).toBe(false);
    expect(shaderLabels.some((l) => l.includes('syncTemporalUpscalerExposure'))).toBe(false);

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sceneColor = builder
      .createTexture('scene-color', { format: 'rgba16float', scale: 0.5 })
      .unwrap();
    const sceneDepth = builder
      .createTexture('scene-depth', { format: 'depth32float', scale: 0.5 })
      .unwrap();
    const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    builder
      .addRasterPass('opaque-scene', {
        colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
        depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode() {},
      })
      .unwrap();
    const extras: Record<string, KernelGraphTextureHandle> = {};
    const extraBuffers: Record<string, KernelGraphBufferHandle> = {};
    const extraBufferResolvers: Record<string, () => BufferId> = {};
    const targets: MutableKernelPipelineTargets = {
      sceneColor,
      sceneDepth,
      currentColor: sceneColor,
      outputTarget,
      sceneScale: 0.5,
      extras,
      extraBuffers,
      extraBufferResolvers,
      setCurrentColor(next) {
        targets.currentColor = next;
      },
      setExtra(key, handle) {
        extras[key] = handle;
      },
      setExtraBuffer(key, handle, resolveId) {
        extraBuffers[key] = handle;
        if (resolveId !== undefined) extraBufferResolvers[key] = resolveId;
      },
    };

    expect(temporalUpscaler.opaqueFeature.install(builder, targets).ok).toBe(true);
    expect(extras[TEMPORAL_UPSCALER_OPAQUE_GUIDE_EXTRA_KEY]).toBeDefined();
    expect(temporalUpscaler.feature.install(builder, targets).ok).toBe(true);

    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const info = compiled.inspect();
    const opaquePasses = info.passes.filter((p) => p.name === 'temporal-upscaler-measure-opaque');
    expect(opaquePasses).toHaveLength(1);
    const opaqueRes = info.resources.find((r) => r.name === 'temporal-upscaler-opaque-guide');
    expect(opaqueRes).toMatchObject({ width: 64, height: 64 });
    const dilatePass = info.passes.find((p) => p.name === 'temporal-upscaler-dilate');
    expect(dilatePass).toBeDefined();
    expect(opaquePasses[0]?.index ?? Number.POSITIVE_INFINITY).toBeLessThan(
      dilatePass?.index ?? -1,
    );

    temporalUpscaler.dispose();
  });

  it.each([
    { width: 3840, height: 2160, compute: true, thin: false, history: 1 },
    { width: 1918, height: 1078, compute: true, thin: true, history: 2 },
    { width: 1918, height: 1078, compute: false, thin: false, history: 1 },
  ] as const)('matches TemporalUpscaler analysis to the aligned scene and accounts for all temporary targets at $width x $height (compute $compute)', ({
    width,
    height,
    compute,
    thin,
    history,
  }) => {
    const { assets } = createMockAssets();
    const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
      renderScale: 0.5,
      supportsCompute: compute,
      thinGeometryDetection: thin,
      historyScale: history,
      emitHalfOutput: true,
      maxColorAttachments: 4,
      maxColorAttachmentBytesPerSample: 32,
      rgba16floatRenderable: true,
    }).unwrap();
    const graph = compileKernelRenderPipeline(
      createKernelStandardPipeline({
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: true,
        supportsScene4Bgl: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        hasSkybox: false,
        hasTransparent: false,
        bloomEnabled: false,
        fxaaEnabled: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        renderScale: 0.5,
        surfaceWidth: width,
        surfaceHeight: height,
      }),
      [temporalUpscaler.opaqueFeature, temporalUpscaler.feature],
      { surfaceSize: { width, height } },
    )
      .unwrap()
      .inspect();
    const budget = temporalUpscaler.inspectHistoryBudget(width, height, 0.5);
    const targets = graph.resources.filter(
      (r) => r.origin === 'transient' && r.name.startsWith('temporal-upscaler-'),
    );
    expect(graph.resources.find((r) => r.name === 'standard-hdr-color')).toMatchObject(
      budget.inputExtent,
    );
    expect(budget.historyExtent).toEqual({ width: width * history, height: height * history });
    for (const suffix of [
      'hist-color-read',
      'hist-color-write',
      'hist-stab-read',
      'hist-stab-write',
      'res-source-color',
      'res-store-stab',
    ]) {
      expect(
        graph.resources.find((r) => r.name === `kernel.temporalUpscaler.${suffix}`),
        suffix,
      ).toMatchObject(budget.historyExtent);
    }
    for (const suffix of ['res-source-guide', 'res-store-guide', 'fallback-vel']) {
      expect(
        graph.resources.find((r) => r.name === `kernel.temporalUpscaler.${suffix}`),
        suffix,
      ).toMatchObject(budget.inputExtent);
    }
    const moire = compute ? budget.inputExtent : { width, height };
    const dilated = compute ? budget.inputExtent : budget.historyExtent;
    for (const side of ['read', 'write']) {
      for (const [name, extent] of Object.entries({ guide: { width, height }, moire, dilated })) {
        const label = `kernel.temporalUpscaler.${name}-${side}`;
        expect(
          graph.resources.find((r) => r.name === label),
          label,
        ).toMatchObject(extent);
      }
    }
    expect(budget.dilatedHistoryBytes).toBe(2 * dilated.width * dilated.height * 8);
    expect(budget.guideHistoryBytes).toBe(2 * width * height * 8);
    expect(budget.moireHistoryBytes).toBe(2 * moire.width * moire.height * 8);
    expect(targets.some((r) => r.name === 'temporal-upscaler-rejection')).toBe(true);
    expect(targets.some((r) => r.name === 'temporal-upscaler-half-color')).toBe(compute);
    expect(targets.some((r) => r.name === 'temporal-upscaler-resolved-color')).toBe(history === 2);
    for (const target of targets) {
      const outputSized =
        target.name === 'temporal-upscaler-resolved-color' ||
        (!compute &&
          (target.name === 'temporal-upscaler-rejection' ||
            target.name === 'temporal-upscaler-flicker-error'));
      const size =
        target.name === 'temporal-upscaler-half-color'
          ? { width: width / 2, height: height / 2 }
          : outputSized
            ? budget.outputExtent
            : budget.inputExtent;
      expect(target, target.name).toMatchObject(size);
    }
    expect(budget.transientGraphBytes).toBe(targets.reduce((sum, t) => sum + t.estimatedBytes, 0));
    temporalUpscaler.dispose();
  });

  it('switches TemporalUpscaler to full reconstruction when sceneCoverage or secondaryReactivity is attached (A7)', () => {
    const { assets } = createMockAssets();
    const temporalUpscaler = createTemporalUpscalerKernelFeature(assets).unwrap();

    const compileWithExtras = (withCov: boolean, withSec: boolean) => {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder
        .createTexture('scene-color', { format: 'rgba16float', scale: 0.5 })
        .unwrap();
      const sceneDepth = builder
        .createTexture('scene-depth', { format: 'depth32float', scale: 0.5 })
        .unwrap();
      const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      builder
        .addRasterPass('opaque-scene', {
          colorAttachments: [{ target: sceneColor, loadOp: 'clear', storeOp: 'store' }],
          depthAttachment: { target: sceneDepth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
          encode() {},
        })
        .unwrap();
      const extras: Record<string, KernelGraphTextureHandle> = {};
      if (withCov) {
        extras[SCENE_COVERAGE_EXTRA_KEY] = builder
          .importTexture('cov', { format: 'rgba16float' }, () => 1 as TextureId)
          .unwrap();
      }
      extras[TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY] = builder
        .importTexture(
          'translucency',
          { format: 'rgba16float', width: 32, height: 32 },
          () => 3 as TextureId,
        )
        .unwrap();
      if (withSec) {
        extras[SCENE_SECONDARY_REACTIVITY_EXTRA_KEY] = builder
          .importTexture('sec', { format: 'rgba8unorm' }, () => 2 as TextureId)
          .unwrap();
      }
      const extraBuffers: Record<string, KernelGraphBufferHandle> = {};
      const extraBufferResolvers: Record<string, () => BufferId> = {};
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        sceneScale: 0.5,
        currentColor: sceneColor,
        outputTarget,
        extras,
        extraBuffers,
        extraBufferResolvers,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(key, handle) {
          extras[key] = handle;
        },
        setExtraBuffer(key, handle, resolveId) {
          extraBuffers[key] = handle;
          if (resolveId !== undefined) extraBufferResolvers[key] = resolveId;
        },
      };
      expect(temporalUpscaler.opaqueFeature.install(builder, targets).ok).toBe(true);
      expect(temporalUpscaler.feature.install(builder, targets).ok).toBe(true);
      return builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
    };

    const leanGraph = compileWithExtras(false, false);
    expect(leanGraph.resources.some((r) => r.name === 'temporal-upscaler-dilated-current')).toBe(
      false,
    );

    const covGraph = compileWithExtras(true, false);
    expect(covGraph.resources.some((r) => r.name === 'temporal-upscaler-dilated-current')).toBe(
      true,
    );

    const secGraph = compileWithExtras(false, true);
    expect(secGraph.resources.some((r) => r.name === 'temporal-upscaler-dilated-current')).toBe(
      true,
    );
    for (const graph of [leanGraph, covGraph, secGraph]) {
      // Reconstruction derives the sampling lattice from the bound scene texture.
      expect(
        graph.resources.find((r) => r.name === 'temporal-upscaler-composed-scene'),
      ).toMatchObject({
        width: 32,
        height: 32,
      });
    }

    temporalUpscaler.dispose();
  });

  it('upgrades standard-scene-velocity to rg32uint when any draw sets reactive > 0 (A7)', () => {
    const { assets } = createMockAssets();
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);

    const compileVelFormat = () => {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const sceneColor = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
      const sceneDepth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const outputTarget = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
      const extras: Record<string, KernelGraphTextureHandle> = {};
      const extraBuffers: Record<string, KernelGraphBufferHandle> = {};
      const extraBufferResolvers: Record<string, () => BufferId> = {};
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        currentColor: sceneColor,
        outputTarget,
        sceneScale: 0.5,
        extras,
        extraBuffers,
        extraBufferResolvers,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(key, handle) {
          extras[key] = handle;
        },
        setExtraBuffer(key, handle, resolveId) {
          extraBuffers[key] = handle;
          if (resolveId !== undefined) extraBufferResolvers[key] = resolveId;
        },
      };
      expect(vel.feature.install(builder, targets).ok).toBe(true);
      return builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
    };

    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    vel.setDraws([
      {
        vertexBuf: 1 as BufferId,
        vertexCount: 3,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: ident,
        prevModel: ident,
        writeVelocity: false,
        motionValid: true,
        reactive: 0,
      },
    ]);
    expect(vel.hasReactiveDraws()).toBe(false);
    const basic = compileVelFormat();
    expect(basic.resources.find((r) => r.name === 'standard-scene-velocity')?.format).toBe(
      'r32uint',
    );
    expect(basic.resources.some((r) => r.name === 'standard-scene-coverage')).toBe(false);

    vel.setDraws([
      {
        vertexBuf: 1 as BufferId,
        vertexCount: 3,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: ident,
        prevModel: ident,
        writeVelocity: false,
        motionValid: true,
        reactive: 1,
      },
    ]);
    expect(vel.hasReactiveDraws()).toBe(true);
    const reactive = compileVelFormat();
    expect(reactive.resources.find((r) => r.name === 'standard-scene-velocity')?.format).toBe(
      'rg32uint',
    );
    vel.dispose();
  });

  it('splits colorless static standard-depth-prepass from moving-only standard-depth-velocity sharing primed scene-depth (C-P0-5)', () => {
    const { assets, registeredShaders } = createMockAssets();
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);

    // Shader registration contracts: colorless depth prepass + r32uint moving velocity, both Reverse-Z >= & @invariant.
    const prepassShaderEntry = [...registeredShaders.entries()].find(
      ([, d]) => d.label === 'kernel.scene-velocity.depth-prepass',
    );
    const velShaderEntry = [...registeredShaders.entries()].find(
      ([, d]) => d.label === 'kernel.scene-velocity.writer',
    );
    expect(prepassShaderEntry?.[1].colorFormats).toEqual([]);
    expect(prepassShaderEntry?.[1].fragmentEntryPoint).toBeUndefined();
    expect(prepassShaderEntry?.[1].depthStencil).toMatchObject({
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    });
    expect(prepassShaderEntry?.[1].code).toContain('@invariant');
    expect(velShaderEntry?.[1].colorTargets).toEqual([{ format: 'r32uint' }]);
    expect(velShaderEntry?.[1].depthStencil).toMatchObject({
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    });

    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const moved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);
    vel.setDraws([
      {
        vertexBuf: 11 as BufferId,
        vertexCount: 3,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: ident,
        prevModel: ident,
        writeVelocity: false,
        motionValid: true,
        reactive: 0,
      },
      {
        vertexBuf: 22 as BufferId,
        vertexCount: 6,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: moved,
        prevModel: ident,
        writeVelocity: true,
        motionValid: true,
        reactive: 0,
      },
    ]);

    const baseTopo: KernelStandardGraphTopology = {
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: true,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 0,
      hasSkybox: false,
      hasTransparent: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: false,
    };

    // 1. Forward 1x: static colorless `standard-depth-prepass` -> moving-only `standard-depth-velocity`
    //    (loadOp:'load') -> `standard-forward-opaque` (loadOp:'load'), with zero duplicate prepasses.
    const fwdCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopo),
      [vel.feature],
      { surfaceSize: { width: 128, height: 128 } },
    ).unwrap();
    const fwdInfo = fwdCompiled.inspect();
    const fwdPassNames = fwdInfo.passes.map((p) => p.name);
    expect(fwdPassNames).toContain('standard-depth-prepass');
    expect(fwdPassNames).toContain('standard-depth-velocity');
    expect(fwdPassNames).not.toContain('standard-scene-surface-data');
    expect(fwdPassNames).not.toContain('standard-forward-depth-prepass');
    expect(fwdPassNames.indexOf('standard-depth-prepass')).toBeLessThan(
      fwdPassNames.indexOf('standard-depth-velocity'),
    );
    expect(fwdPassNames.indexOf('standard-depth-velocity')).toBeLessThan(
      fwdPassNames.indexOf('standard-forward-opaque'),
    );

    const fwdPrepass = fwdInfo.passes.find((p) => p.name === 'standard-depth-prepass');
    const fwdVel = fwdInfo.passes.find((p) => p.name === 'standard-depth-velocity');
    const fwdMain = fwdInfo.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(fwdPrepass?.colorAttachments).toEqual([]);
    expect(fwdPrepass?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
      storeOp: 'store',
    });
    expect(fwdVel?.colorAttachments?.map((c) => c.target)).toEqual(['standard-scene-velocity']);
    expect(fwdVel?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'load',
      storeOp: 'store',
    });
    expect(fwdMain?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'load',
    });

    // Verify draw split at encode time: static buffer 11 runs ONLY in prepass; moving buffer 22 ONLY in velocity.
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const sc = builder.createTexture('scene-color', { format: 'rgba16float' }).unwrap();
    const sd = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
    const out = builder.importSurface('surface', { format: 'bgra8unorm' }).unwrap();
    const extras: Record<string, KernelGraphTextureHandle> = {};
    vel.feature
      .install(builder, {
        sceneColor: sc,
        sceneDepth: sd,
        currentColor: sc,
        outputTarget: out,
        extras,
        setCurrentColor() {},
        setExtra(k, h) {
          extras[k] = h;
        },
      })
      .unwrap();
    const splitCompiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const rec = new FrameRecorder();
    splitCompiled.record(rec, {
      width: 64,
      height: 64,
      compositeOnly: false,
      camera: { viewProj: ident, position: [0, 0, 5] },
    } as unknown as KernelStandardPipelineFrame);
    const words = rec.commandSlice;
    const drawnPerPass: { shader: number; vb: number; vertices: number }[][] = [];
    let activePassDraws: { shader: number; vb: number; vertices: number }[] = [];
    let currentShader = 0;
    let currentVb = 0;
    for (let cursor = 0; cursor < words.length; ) {
      const hdr = words[cursor] as number;
      const op = hdr & 0xffff;
      const len = hdr >>> 16;
      if (op === CMD_BEGIN_RENDER_PASS) {
        activePassDraws = [];
        drawnPerPass.push(activePassDraws);
      } else if (op === CMD_SET_SHADER_PIPELINE) {
        currentShader = words[cursor + 1] as number;
      } else if (op === CMD_RHI_SET_VB) {
        currentVb = words[cursor + 2] as number;
      } else if (op === CMD_RHI_DRAW) {
        activePassDraws.push({
          shader: currentShader,
          vb: currentVb,
          vertices: words[cursor + 1] as number,
        });
      }
      cursor += len;
    }
    expect(drawnPerPass).toHaveLength(2);
    expect(drawnPerPass[0]).toEqual([{ shader: prepassShaderEntry?.[0], vb: 11, vertices: 3 }]);
    expect(drawnPerPass[1]).toEqual([{ shader: velShaderEntry?.[0], vb: 22, vertices: 6 }]);

    vel.dispose();
  });

  it('gates Deferred AfterBasePass read-only velocity on real pre-BasePass depth consumers and EVelocityOutputPass (P2-11a)', () => {
    const { assets, registeredShaders } = createMockAssets();
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    try {
      const slots = new RenderPluginSlotRegistry();
      mountRenderPluginsSync(slots, [deferredPipelinePlugin]);
      const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const moved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]);

      // Verify read-only velocity PSO uses TStaticDepthStencilState<false, CF_DepthNearOrEqual>,
      // @invariant position, and no private per-draw dynamic-offset UBO layout.
      const roVelEntry = [...registeredShaders.entries()].find(
        ([, d]) => d.label === 'kernel.scene-velocity.writer-ro',
      );
      expect(roVelEntry).toBeDefined();
      expect(roVelEntry?.[1].depthStencil).toMatchObject({
        format: 'depth32float',
        depthWriteEnabled: false,
        depthCompare: 'greater-equal',
      });
      expect(roVelEntry?.[1].code).toContain('@invariant');
      expect(roVelEntry?.[1].bindGroupLayouts).toBeUndefined();

      const baseDeferredTopo: KernelStandardGraphTopology = {
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: true,
        supportsScene4Bgl: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        hasSkybox: false,
        hasTransparent: false,
        bloomEnabled: false,
        fxaaEnabled: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        deferredPath: true,
        compactGbuffer: true,
      };

      vel.setDraws([
        {
          vertexBuf: 11 as BufferId,
          vertexCount: 3,
          indexBuf: undefined,
          indexCount: 0,
          isUint32: false,
          currModel: ident,
          prevModel: ident,
          writeVelocity: false,
          motionValid: true,
          reactive: 0,
        },
        {
          vertexBuf: 22 as BufferId,
          vertexCount: 6,
          indexBuf: undefined,
          indexCount: 0,
          isUint32: false,
          currModel: moved,
          prevModel: ident,
          writeVelocity: true,
          motionValid: true,
          reactive: 0,
        },
      ]);

      // 1. Clean Deferred (no pre-BasePass depth consumers): omits standard-depth-prepass,
      //    standard-gbuffer clears deferred-depth without DRAW_FLAG_SEEDED_DEPTH, and
      //    standard-depth-velocity runs AfterBasePass read-only with moving draws only.
      const defCompiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(baseDeferredTopo, { slots }),
        [vel.feature],
        { surfaceSize: { width: 128, height: 128 } },
      ).unwrap();
      const defInfo = defCompiled.inspect();
      const defNames = defInfo.passes.map((p) => p.name);
      expect(defNames).not.toContain('standard-depth-prepass');
      expect(defNames.indexOf('standard-gbuffer')).toBeLessThan(
        defNames.indexOf('standard-depth-velocity'),
      );
      expect(
        defInfo.passes.find((p) => p.name === 'standard-gbuffer')?.depthAttachment,
      ).toMatchObject({ target: 'deferred-depth', loadOp: 'clear' });
      expect(
        defInfo.passes.find((p) => p.name === 'standard-depth-velocity')?.depthAttachment,
      ).toMatchObject({ target: 'deferred-depth', loadOp: 'load', readOnly: true });

      const rec = new FrameRecorder();
      defCompiled.record(rec, {
        width: 128,
        height: 128,
        compositeOnly: false,
        supportsScene4Bgl: true,
        skipScene4BglDraw: false,
        camera: { viewProj: ident, position: [0, 0, 5], cullMask: 0xffff_ffff },
        clearColor: [0, 0, 0, 1],
        clearColorOp: 'clear',
        clearDepthOp: 'clear',
        mainCullId: 1,
        viewUniformOffset: 0,
        viewUniformLength: 64,
        skinnedObjectCount: 0,
        customOpaqueDraws: [],
        customTransparentDraws: [],
        customShadowQueues: [],
        customDeferredGbufferQueues: [],
        fallbackDraws: [],
        shadowBindSet: 1,
        tonemapUboBytes: new Uint8Array(64),
        postSampler: 1,
        defaultWhiteTexture: 1,
        colorLutTextureId: 0,
        shaders: {
          gbufferCompact: 500,
          gbufferCompactSkinned: 501,
          deferredGbufferCompact: 500,
          deferredGbufferCompactUntextured: 500,
          deferredGbuffer: 500,
          deferredGbufferUntextured: 500,
          deferredLighting: 502,
          tonemapOutput: 503,
          tonemapLdr: 504,
        },
      } as unknown as KernelStandardPipelineFrame);

      const words = rec.commandSlice;
      const roDrawnVbs: number[] = [];
      const gbufDrawFlags: number[] = [];
      let curShader = 0;
      let curVb = 0;
      for (let cursor = 0; cursor < words.length; ) {
        const hdr = words[cursor] as number;
        const op = hdr & 0xffff;
        const len = hdr >>> 16;
        if (op === CMD_SET_SHADER_PIPELINE) curShader = words[cursor + 1] as number;
        else if (op === CMD_RHI_SET_VB) curVb = words[cursor + 2] as number;
        else if (op === CMD_RHI_DRAW && curShader === roVelEntry?.[0]) roDrawnVbs.push(curVb);
        else if (op === CMD_DRAW_RENDERERS && len === 11) {
          gbufDrawFlags.push(((words[cursor + 2] as number) >>> 16) & 0xffff);
        }
        cursor += len;
      }
      expect(roDrawnVbs).toEqual([22]);
      expect(gbufDrawFlags.length).toBeGreaterThan(0);
      expect(gbufDrawFlags.every((f) => (f & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);

      // 2. Stencil-bearing depth uses DepthRead_StencilWrite (depth readOnly, stencil writable).
      const stencilInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline({ ...baseDeferredTopo, hasStencil: true }, { slots }),
        [vel.feature],
        { surfaceSize: { width: 128, height: 128 } },
      )
        .unwrap()
        .inspect();
      expect(
        stencilInfo.passes.find((p) => p.name === 'standard-depth-velocity')?.depthAttachment,
      ).toMatchObject({
        loadOp: 'load',
        readOnly: true,
        stencilLoadOp: 'load',
        stencilStoreOp: 'store',
        stencilReadOnly: false,
      });

      // 3. Deferred at renderScale=0.5 WITHOUT coverage pass (TemporalUpscaler) still activates AfterBasePass
      //    (proving prepass skipping is NOT hardcoded to Deferred 1x).
      const scaledTemporalUpscalerInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline({ ...baseDeferredTopo, renderScale: 0.5 }, { slots }),
        [vel.feature],
        { surfaceSize: { width: 128, height: 128 } },
      )
        .unwrap()
        .inspect();
      expect(scaledTemporalUpscalerInfo.passes.map((p) => p.name)).not.toContain(
        'standard-depth-prepass',
      );
      expect(
        scaledTemporalUpscalerInfo.passes.find((p) => p.name === 'standard-depth-velocity')
          ?.depthAttachment,
      ).toMatchObject({ readOnly: true });

      // 4. Every real pre-BasePass depth consumer retains split prepass -> velocity -> gbuffer(load).
      const checkRetainsPrepass = (
        label: string,
        topoOverride: Partial<KernelStandardGraphTopology>,
        extraFeatures: readonly (typeof vel.feature)[] = [],
      ) => {
        const info = compileKernelRenderPipeline(
          createKernelStandardPipeline({ ...baseDeferredTopo, ...topoOverride }, { slots }),
          [vel.feature, ...extraFeatures],
          { surfaceSize: { width: 128, height: 128 } },
        )
          .unwrap()
          .inspect();
        const names = info.passes.map((p) => p.name);
        expect(names, label).toContain('standard-depth-prepass');
        expect(
          info.passes.find((p) => p.name === 'standard-depth-velocity')?.depthAttachment,
          label,
        ).toMatchObject({ loadOp: 'load', readOnly: false });
        expect(
          info.passes.find((p) => p.name === 'standard-gbuffer')?.depthAttachment,
          label,
        ).toMatchObject({ loadOp: 'load' });
      };

      checkRetainsPrepass('computeAoBeforeBasePass', { computeAoBeforeBasePass: true });
      checkRetainsPrepass('selectiveBasePassOutputs', { selectiveBasePassOutputs: true });
      checkRetainsPrepass('dbufferDecals', { dbufferDecals: true });
      checkRetainsPrepass('clusterLodTwoPass', { clusterLodTwoPass: true });
      checkRetainsPrepass('hasExternalDepthTarget', { hasExternalDepthTarget: true });
      checkRetainsPrepass('explicit EVelocityOutputPass.DepthPass', {
        velocityOutputPass: VelocityOutputPass.DepthPass,
      });

      // Real coverage pass (TAAU at renderScale=0.5 with emitCoverage=true) keeps full prepass.
      vel.setEmitCoverage(true);
      checkRetainsPrepass('TAAU coverage pass at renderScale=0.5', { renderScale: 0.5 });
      vel.setEmitCoverage(false);

      // Real material-classification pass reading prepass depth keeps full prepass.
      vel.setEmitMaterialClassification(true);
      checkRetainsPrepass('TemporalUpscaler material-classification pass', {});
      vel.setEmitMaterialClassification(false);

      // Direct feature install with prepassCenterDepth or prepassDisabled never activates AfterBasePass.
      for (const extraKey of [PREPASS_CENTER_DEPTH_EXTRA_KEY, PREPASS_DISABLED_EXTRA_KEY]) {
        const b = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
        const sc = b.createTexture('c', { format: 'rgba16float' }).unwrap();
        const sd = b.createTexture('d', { format: 'depth32float' }).unwrap();
        const aux = b.createTexture('aux', { format: 'depth32float' }).unwrap();
        const out = b.importSurface('s', { format: 'bgra8unorm' }).unwrap();
        const extras: Record<string, KernelGraphTextureHandle> = { [extraKey]: aux };
        const extraMeta: Record<string, unknown> = {
          velocityPrepassPolicyInput: { deferredGbufferEnabled: true, forwardPath: false },
        };
        const targets: MutableKernelPipelineTargets = {
          sceneColor: sc,
          sceneDepth: sd,
          hdrFormat: 'rgba16float',
          extras,
          extraMeta,
          setExtra: (k, v) => {
            extras[k] = v;
          },
          setExtraMeta: (k, v) => {
            extraMeta[k] = v;
          },
          outputTarget: out,
        };
        vel.feature.install(b, targets).unwrap();
        expect(extraMeta.installAfterBasePassVelocity, extraKey).toBeUndefined();
      }

      // BasePass velocity (deferredVisibleSurface -> deferredGbufVelocity) emits neither prepass nor AfterBasePass velocity.
      const basePassInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          { ...baseDeferredTopo, compactGbuffer: false, deferredVisibleSurface: true },
          { slots },
        ),
        [vel.feature],
        { surfaceSize: { width: 128, height: 128 } },
      )
        .unwrap()
        .inspect();
      expect(basePassInfo.passes.map((p) => p.name)).not.toContain('standard-depth-prepass');
      expect(basePassInfo.passes.map((p) => p.name)).not.toContain('standard-depth-velocity');
    } finally {
      vel.dispose();
    }
  });
});
