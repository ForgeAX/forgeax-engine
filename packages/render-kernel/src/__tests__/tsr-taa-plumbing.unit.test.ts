import { describe, expect, it } from 'vitest';
import type { KernelOwnedAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelGraphTextureHandle, MutableKernelPipelineTargets } from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  createSceneVelocityKernelFeature,
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
} from '../pipeline/features/scene-velocity-feature.js';
import { haltonJitterNdc } from '../pipeline/features/taa-feature.js';
import {
  computeTsrJitter,
  createTsrKernelFeature,
  TSR_OPAQUE_GUIDE_EXTRA_KEY,
} from '../pipeline/features/tsr-feature.js';
import type { KernelStandardPipelineFrame } from '../pipeline/types.js';

function createMockAssets() {
  let nextId = 1;
  const events: string[] = [];
  const createdTextures = new Map<number, { label?: string; seeded: boolean }>();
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
          return () => ok(nextId++ as ShaderProgramId);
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
  return { assets, events, createdTextures };
}

describe('TSR & TAA plumbing fixes (A1–A7)', () => {
  it('TemporalHistoryPool.acquire destroys old textures before allocating replacements (A5)', () => {
    const { assets, events, createdTextures } = createMockAssets();
    const pool = new TemporalHistoryPool(assets);

    const first = pool
      .acquire('tsr.color', {
        width: 128,
        height: 128,
        format: 'rgba16float',
        labelPrefix: 'tsr-history-color-',
        seedZeros: true,
      })
      .unwrap();
    expect(first.generation).toBe(1);
    expect(createdTextures.get(first.read)?.label).toBe('tsr-history-color-a');
    expect(createdTextures.get(first.write)?.label).toBe('tsr-history-color-b');
    expect(createdTextures.get(first.read)?.seeded).toBe(true);

    events.length = 0;
    const second = pool
      .acquire('tsr.color', {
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

  it('haltonJitterNdc matches WebGPU +Y up NDC sign of computeTsrJitter (A1)', () => {
    const width = 640;
    const height = 360;
    const taaOut: [number, number] = [0, 0];
    const tsrOut: [number, number] = [0, 0];
    for (let f = 0; f < 16; f++) {
      haltonJitterNdc(f, width, height, taaOut, 8);
      computeTsrJitter(f, width, height, 1.0, tsrOut, undefined, false);
      expect(taaOut[0]).toBeCloseTo(tsrOut[0], 7);
      expect(taaOut[1]).toBeCloseTo(tsrOut[1], 7);
    }
    // Sample 1: Halton(1, 3) = 1/3 => jyPx = -1/6 => -jyPx * 2 / H = +1 / (3 * H) > 0
    haltonJitterNdc(0, width, height, taaOut, 16);
    expect(taaOut[1]).toBeCloseTo(1 / (3 * height), 7);
    // Sample 2: Halton(2, 3) = 2/3 => jyPx = +1/6 => -jyPx * 2 / H = -1 / (3 * H) < 0
    haltonJitterNdc(1, width, height, taaOut, 16);
    expect(taaOut[1]).toBeCloseTo(-1 / (3 * height), 7);
  });

  it('splits tsr-measure-opaque to before-transparent and avoids duplicate before-post pass (A4)', () => {
    const { assets } = createMockAssets();
    const tsr = createTsrKernelFeature(assets, {
      resurrectionInterval: 17,
    }).unwrap();

    expect(tsr.opaqueFeature.stage).toBe('before-transparent');
    expect(tsr.feature.stage).toBe('before-post');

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
    const targets: MutableKernelPipelineTargets = {
      sceneColor,
      sceneDepth,
      currentColor: sceneColor,
      outputTarget,
      sceneScale: 0.5,
      extras,
      setCurrentColor(next) {
        targets.currentColor = next;
      },
      setExtra(key, handle) {
        extras[key] = handle;
      },
    };

    expect(tsr.opaqueFeature.install(builder, targets).ok).toBe(true);
    expect(extras[TSR_OPAQUE_GUIDE_EXTRA_KEY]).toBeDefined();
    expect(tsr.feature.install(builder, targets).ok).toBe(true);

    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const info = compiled.inspect();
    const opaquePasses = info.passes.filter((p) => p.name === 'tsr-measure-opaque');
    expect(opaquePasses).toHaveLength(1);
    const opaqueRes = info.resources.find((r) => r.name === 'tsr-opaque-guide');
    expect(opaqueRes).toMatchObject({ width: 64, height: 64 });
    const dilatePass = info.passes.find((p) => p.name === 'tsr-dilate');
    expect(dilatePass).toBeDefined();
    expect(opaquePasses[0]?.index ?? Number.POSITIVE_INFINITY).toBeLessThan(
      dilatePass?.index ?? -1,
    );

    tsr.dispose();
  });

  it('switches TSR to full reconstruction when sceneCoverage or secondaryReactivity is attached (A7)', () => {
    const { assets } = createMockAssets();
    const tsr = createTsrKernelFeature(assets).unwrap();

    const compileWithExtras = (withCov: boolean, withSec: boolean) => {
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
      const extras: Record<string, KernelGraphTextureHandle> = {};
      if (withCov) {
        extras[SCENE_COVERAGE_EXTRA_KEY] = builder
          .importTexture('cov', { format: 'rgba16float' }, () => 1 as TextureId)
          .unwrap();
      }
      if (withSec) {
        extras[SCENE_SECONDARY_REACTIVITY_EXTRA_KEY] = builder
          .importTexture('sec', { format: 'rgba8unorm' }, () => 2 as TextureId)
          .unwrap();
      }
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        currentColor: sceneColor,
        outputTarget,
        extras,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(key, handle) {
          extras[key] = handle;
        },
      };
      expect(tsr.opaqueFeature.install(builder, targets).ok).toBe(true);
      expect(tsr.feature.install(builder, targets).ok).toBe(true);
      return builder
        .compile({ surfaceSize: { width: 64, height: 64 } })
        .unwrap()
        .inspect();
    };

    const leanGraph = compileWithExtras(false, false);
    expect(leanGraph.resources.some((r) => r.name === 'tsr-dilated-current')).toBe(false);

    const covGraph = compileWithExtras(true, false);
    expect(covGraph.resources.some((r) => r.name === 'tsr-dilated-current')).toBe(true);

    const secGraph = compileWithExtras(false, true);
    expect(secGraph.resources.some((r) => r.name === 'tsr-dilated-current')).toBe(true);

    tsr.dispose();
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
      const targets: MutableKernelPipelineTargets = {
        sceneColor,
        sceneDepth,
        currentColor: sceneColor,
        outputTarget,
        sceneScale: 0.5,
        extras,
        setCurrentColor(next) {
          targets.currentColor = next;
        },
        setExtra(key, handle) {
          extras[key] = handle;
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
});
