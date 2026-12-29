import { describe, expect, it } from 'vitest';
import {
  DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL as REDUCE_BATCH4_FROM_BARREL,
  DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL as SEED_BATCH_FROM_BARREL,
} from '../hzb-ssr-ssao-wgsl.js';
import {
  DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
} from '../hzb-wgsl.js';
import {
  addKernelDepthPyramidPasses,
  buildKernelDepthPyramidPlan,
  canReduceDepthPyramidLdsStep,
  createKernelDepthPyramidShaders,
  DEPTH_PYRAMID_EMPTY_DEPTH,
  HZB_GROUP_TILE_SIZE,
  HZB_MAX_MIP_BATCH_SIZE,
  type KernelDepthPyramidPlan,
  linearizeReverseZDepth,
  planKernelDepthPyramidComputeBatches,
} from '../kernel-srp/depth-pyramid.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-srp/kernel-interfaces.js';
import { type BindingSetId, ok, type ShaderProgramId } from '../kernel-srp/kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../kernel-srp/types.js';

function createMockAssets() {
  let nextId = 1;
  const registered: Array<{
    readonly id: ShaderProgramId;
    readonly label?: string | undefined;
    readonly computeEntryPoint?: string | undefined;
  }> = [];
  const destroyed: ShaderProgramId[] = [];
  const assets = {
    registerShaderProgram(desc: {
      readonly label?: string | undefined;
      readonly computeEntryPoint?: string | undefined;
    }) {
      const id = nextId++ as ShaderProgramId;
      registered.push({ id, label: desc.label, computeEntryPoint: desc.computeEntryPoint });
      return ok(id);
    },
    destroyShaderProgram(id: ShaderProgramId) {
      destroyed.push(id);
      return ok(undefined);
    },
  } as unknown as KernelAssetApi;
  return { assets, registered, destroyed };
}

interface RecordedComputePass {
  readonly name: string;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly textureReads: readonly KernelGraphTextureViewHandle[];
  readonly textureWrites: readonly KernelGraphTextureViewHandle[];
  readonly boundSlots: Array<{ readonly slot: number; readonly baseMipLevel: number }>;
  readonly dispatches: Array<{
    readonly shader: ShaderProgramId;
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }>;
}

function createRecordingGraphBuilder(frame: KernelStandardPipelineFrame) {
  let nextTexId = 1;
  let nextBgId = 1;
  const computePasses: RecordedComputePass[] = [];
  const rasterPassNames: string[] = [];
  const copyPassNames: string[] = [];

  const builder = {
    createTexture(name: string, desc: { readonly format: string }) {
      return ok({
        kind: 'graph-texture',
        id: nextTexId++,
        name,
        origin: 'transient',
        format: desc.format,
      } as unknown as KernelGraphTextureHandle);
    },
    view(
      texture: KernelGraphTextureHandle,
      desc: {
        readonly baseMipLevel?: number;
        readonly mipLevelCount?: number;
        readonly aspect?: string;
      },
    ) {
      return {
        kind: 'graph-texture-view',
        texture,
        baseMipLevel: desc.baseMipLevel ?? 0,
        mipLevelCount: desc.mipLevelCount,
        baseArrayLayer: 0,
        aspect: desc.aspect ?? 'all',
      } as unknown as KernelGraphTextureViewHandle;
    },
    addComputePass(
      name: string,
      desc: {
        readonly when?: ((f: KernelStandardPipelineFrame) => boolean) | undefined;
        readonly textureReads?: readonly KernelGraphTextureViewHandle[];
        readonly textureWrites?: readonly KernelGraphTextureViewHandle[];
        prepare?: (f: KernelStandardPipelineFrame, res: unknown) => void;
        encode: (pass: unknown, f: KernelStandardPipelineFrame, res: unknown) => void;
      },
    ) {
      const boundSlots: Array<{ readonly slot: number; readonly baseMipLevel: number }> = [];
      const dispatches: Array<{
        readonly shader: ShaderProgramId;
        readonly x: number;
        readonly y: number;
        readonly z: number;
      }> = [];
      const resources = {
        writeUniform: () => ({ offset: 0, length: 16 }),
        beginBindingSet: () => ({
          bindUniformSlice: () => undefined,
          finish: () => nextBgId++ as BindingSetId,
        }),
        bindTexture: (_b: unknown, slot: number, ref: { readonly baseMipLevel?: number }) => {
          boundSlots.push({ slot, baseMipLevel: ref.baseMipLevel ?? 0 });
        },
      };
      const pass = {
        dispatch(
          shader: ShaderProgramId,
          _bg: BindingSetId,
          _uOff: number,
          _uLen: number,
          x: number,
          y: number,
          z: number,
        ) {
          dispatches.push({ shader, x, y, z });
        },
      };
      desc.prepare?.(frame, resources);
      desc.encode(pass, frame, resources);
      computePasses.push({
        name,
        when: desc.when,
        textureReads: desc.textureReads ?? [],
        textureWrites: desc.textureWrites ?? [],
        boundSlots,
        dispatches,
      });
      return ok(undefined);
    },
    addRasterPass(name: string) {
      rasterPassNames.push(name);
      return ok(undefined);
    },
    addCopyTexturePass(name: string) {
      copyPassNames.push(name);
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

  return { builder, computePasses, rasterPassNames, copyPassNames };
}

function makeFrame(
  width: number,
  height: number,
  compositeOnly = false,
): KernelStandardPipelineFrame {
  return {
    width,
    height,
    sampleCount: 1,
    compositeOnly,
    camera: { near: 0.1, far: 1000, position: [0, 0, 0], viewProj: new Float32Array(16) },
  } as unknown as KernelStandardPipelineFrame;
}

function reduceSeedPixel(
  srcDepth: Float32Array,
  srcW: number,
  fx0: number,
  fy0: number,
  fx1: number,
  fy1: number,
  furthest: boolean,
  near: number,
  far: number,
): number {
  let acc = furthest ? 1.0 : 0.0;
  for (let sy = fy0; sy < fy1; sy++) {
    for (let sx = fx0; sx < fx1; sx++) {
      const sample = srcDepth[sy * srcW + sx] ?? 0;
      const valid = Number.isFinite(sample) && sample > 0 && sample <= 1;
      if (furthest) acc = Math.min(acc, valid ? sample : 0.0);
      else if (valid) acc = Math.max(acc, sample);
    }
  }
  return Math.fround(linearizeReverseZDepth(acc, near, far, 0));
}

function reduceCoarsePixel(
  srcArr: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  x: number,
  y: number,
  furthest: boolean,
): number {
  const sx0 = Math.floor((x * srcW) / dstW);
  const sy0 = Math.floor((y * srcH) / dstH);
  const sx1 = Math.min(Math.floor((x * srcW + srcW + dstW - 1) / dstW), srcW);
  const sy1 = Math.min(Math.floor((y * srcH + srcH + dstH - 1) / dstH), srcH);
  let acc = furthest ? 0.0 : DEPTH_PYRAMID_EMPTY_DEPTH;
  for (let sy = sy0; sy < sy1; sy++) {
    for (let sx = sx0; sx < sx1; sx++) {
      const v = srcArr[sy * srcW + sx] ?? DEPTH_PYRAMID_EMPTY_DEPTH;
      acc = furthest ? Math.max(acc, v) : Math.min(acc, v);
    }
  }
  return Math.fround(acc);
}

/** CPU reference mirroring `depth-pyramid-seed.wgsl` + `depth-pyramid-reduce.wgsl` single-mip passes. */
function simulateSingleMipReference(
  srcDepth: Float32Array,
  srcW: number,
  srcH: number,
  plan: KernelDepthPyramidPlan,
  furthest: boolean,
  near: number,
  far: number,
): Float32Array[] {
  const mips: Float32Array[] = [];
  const l0 = plan.levels[0] as { readonly width: number; readonly height: number };
  const m0 = new Float32Array(l0.width * l0.height);
  const padded =
    l0.width > Math.max(Math.floor(srcW / 2), 1) || l0.height > Math.max(Math.floor(srcH / 2), 1);
  for (let y = 0; y < l0.height; y++) {
    for (let x = 0; x < l0.width; x++) {
      const fx0 = padded ? Math.min(x * 2, srcW - 1) : Math.floor((x * srcW) / l0.width);
      const fy0 = padded ? Math.min(y * 2, srcH - 1) : Math.floor((y * srcH) / l0.height);
      const fx1 = padded
        ? Math.min((x + 1) * 2, srcW)
        : Math.min(Math.floor((x * srcW + srcW + l0.width - 1) / l0.width), srcW);
      const fy1 = padded
        ? Math.min((y + 1) * 2, srcH)
        : Math.min(Math.floor((y * srcH + srcH + l0.height - 1) / l0.height), srcH);
      m0[y * l0.width + x] = reduceSeedPixel(
        srcDepth,
        srcW,
        fx0,
        fy0,
        fx1,
        fy1,
        furthest,
        near,
        far,
      );
    }
  }
  mips.push(m0);

  for (let level = 1; level < plan.mipLevelCount; level++) {
    const fine = plan.levels[level - 1] as { readonly width: number; readonly height: number };
    const coarse = plan.levels[level] as { readonly width: number; readonly height: number };
    const prev = mips[level - 1] as Float32Array;
    const out = new Float32Array(coarse.width * coarse.height);
    for (let y = 0; y < coarse.height; y++) {
      for (let x = 0; x < coarse.width; x++) {
        out[y * coarse.width + x] = reduceCoarsePixel(
          prev,
          fine.width,
          fine.height,
          coarse.width,
          coarse.height,
          x,
          y,
          furthest,
        );
      }
    }
    mips.push(out);
  }
  return mips;
}

function reduce4Depth(a: number, b: number, c: number, d: number, furthest: boolean): number {
  return furthest
    ? Math.max(Math.max(a, b), Math.max(c, d))
    : Math.min(Math.min(a, b), Math.min(c, d));
}

function reduceLdsStage(
  shared: Float32Array,
  out: Float32Array,
  outW: number,
  outH: number,
  gx: number,
  gy: number,
  step: number,
  shift: number,
  furthest: boolean,
): void {
  const half = step >> 1;
  const rowStride = half * 8;
  for (let ly = 0; ly < 8; ly += step) {
    for (let lx = 0; lx < 8; lx += step) {
      const lane = ly * 8 + lx;
      const v = reduce4Depth(
        shared[lane] ?? 0,
        shared[lane + half] ?? 0,
        shared[lane + rowStride] ?? 0,
        shared[lane + rowStride + half] ?? 0,
        furthest,
      );
      shared[lane] = v;
      const px = (gx * 8 + lx) >> shift;
      const py = (gy * 8 + ly) >> shift;
      if (px < outW && py < outH) out[py * outW + px] = v;
    }
  }
}

function simulateLdsWorkgroup(
  batch: ReturnType<typeof planKernelDepthPyramidComputeBatches>[number],
  plan: KernelDepthPyramidPlan,
  mips: Float32Array[],
  refM0: Float32Array,
  gx: number,
  gy: number,
  furthest: boolean,
): void {
  const l0 = plan.levels[batch.firstMip] as { readonly width: number; readonly height: number };
  const out0 = mips[batch.firstMip] as Float32Array;
  const shared = new Float32Array(64);
  const srcMipIdx = batch.sourceMip ?? batch.firstMip - 1;
  const srcLevel = batch.kind === 'seed' ? undefined : plan.levels[srcMipIdx];
  const srcArr = batch.kind === 'seed' ? undefined : mips[srcMipIdx];
  for (let ly = 0; ly < 8; ly++) {
    for (let lx = 0; lx < 8; lx++) {
      const idX = gx * 8 + lx;
      const idY = gy * 8 + ly;
      const cX = Math.min(idX, l0.width - 1);
      const cY = Math.min(idY, l0.height - 1);
      const d0 =
        batch.kind === 'seed'
          ? (refM0[cY * l0.width + cX] ?? DEPTH_PYRAMID_EMPTY_DEPTH)
          : reduceCoarsePixel(
              srcArr as Float32Array,
              (srcLevel as { readonly width: number }).width,
              (srcLevel as { readonly height: number }).height,
              l0.width,
              l0.height,
              cX,
              cY,
              furthest,
            );
      shared[ly * 8 + lx] = d0;
      if (idX < l0.width && idY < l0.height) out0[idY * l0.width + idX] = d0;
    }
  }
  for (let stage = 1; stage < batch.mipCount; stage++) {
    const level = plan.levels[batch.firstMip + stage] as {
      readonly width: number;
      readonly height: number;
    };
    const out = mips[batch.firstMip + stage] as Float32Array;
    reduceLdsStage(shared, out, level.width, level.height, gx, gy, 1 << stage, stage, furthest);
  }
}

/** CPU mirror of the UE 5.9 4-mip-per-batch 8x8 LDS reduction shader (`SharedMinDeviceZ`/`SharedMaxDeviceZ`). */
function simulateBatched4MipLds(
  srcDepth: Float32Array,
  srcW: number,
  srcH: number,
  plan: KernelDepthPyramidPlan,
  furthest: boolean,
  near: number,
  far: number,
): Float32Array[] {
  const mips = plan.levels.map((l) => new Float32Array(l.width * l.height));
  const refM0 = simulateSingleMipReference(
    srcDepth,
    srcW,
    srcH,
    plan,
    furthest,
    near,
    far,
  )[0] as Float32Array;
  for (const batch of planKernelDepthPyramidComputeBatches(plan)) {
    const l0 = plan.levels[batch.firstMip] as { readonly width: number; readonly height: number };
    const wgX = Math.ceil(l0.width / HZB_GROUP_TILE_SIZE);
    const wgY = Math.ceil(l0.height / HZB_GROUP_TILE_SIZE);
    for (let gy = 0; gy < wgY; gy++) {
      for (let gx = 0; gx < wgX; gx++) {
        simulateLdsWorkgroup(batch, plan, mips, refM0, gx, gy, furthest);
      }
    }
  }
  return mips;
}

describe('P2-7a: UE 5.9 FHZBBuildCS 4-mip batched LDS HZB reduction', () => {
  it('exports 4-mip LDS WGSL modules from both hzb-wgsl and hzb-ssr-ssao-wgsl barrel with uniform barriers', () => {
    expect(HZB_MAX_MIP_BATCH_SIZE).toBe(4);
    expect(HZB_GROUP_TILE_SIZE).toBe(8);
    expect(SEED_BATCH_FROM_BARREL).toBe(DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL);
    expect(REDUCE_BATCH4_FROM_BARREL).toBe(DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL);

    for (const [label, code, prefix] of [
      ['seed', DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL, 'depth_pyramid_seed'],
      ['reduce', DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL, 'depth_pyramid_reduce'],
    ] as const) {
      expect(code, label).toContain('var<workgroup> SharedMinDeviceZ : array<f32, 64>;');
      expect(code, label).toContain('var<workgroup> SharedMaxDeviceZ : array<f32, 64>;');
      expect(code, label).toContain('@workgroup_size(8, 8, 1)');
      for (const dir of ['furthest', 'closest'] as const) {
        for (const n of [2, 3, 4] as const) {
          const fnName = `${prefix}_${dir}_batch${n}`;
          const start = code.indexOf(`fn ${fnName}(`);
          expect(start, fnName).toBeGreaterThanOrEqual(0);
          const nextFn = code.indexOf('\n@compute', start + 1);
          const body = nextFn > 0 ? code.slice(start, nextFn) : code.slice(start);
          // Uniform barrier guarantee: no early return before workgroupBarrier().
          expect(body, fnName).not.toContain('return;');
          expect(body.match(/workgroupBarrier\(\)/g)?.length).toBe(n - 1);
        }
      }
    }
  });

  it('plans exact 4-mip batches and 1..4 tail batches across power-of-2, rectangular, odd, and NPOT sizes', () => {
    // Power-of-2: 256x256 -> mip0 128x128 (8 mips) => [4, 4]
    const pow2 = buildKernelDepthPyramidPlan(256, 256, { paddedView: true });
    expect(planKernelDepthPyramidComputeBatches(pow2).map((b) => b.mips)).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ]);

    // 1080p NPOT padded: 1920x1080 -> mip0 1024x1024 (11 mips) => [4, 4, 3]
    const p1080 = buildKernelDepthPyramidPlan(1920, 1080, { paddedView: true });
    expect(planKernelDepthPyramidComputeBatches(p1080).map((b) => b.mips)).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8, 9, 10],
    ]);

    // Odd NPOT padded: 333x217 -> mip0 256x128 (9 mips) => [4, 4, 1] (tail of 1, includes 2x1 -> 1x1!)
    const p333 = buildKernelDepthPyramidPlan(333, 217, { paddedView: true });
    expect(planKernelDepthPyramidComputeBatches(p333).map((b) => b.mips)).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8],
    ]);

    // Rectangular odd padded: 101x63 -> mip0 64x32 (7 mips, tail 4x2, 2x1, 1x1) => [4, 3]
    const p101 = buildKernelDepthPyramidPlan(101, 63, { paddedView: true });
    expect(canReduceDepthPyramidLdsStep(p101.levels[5], p101.levels[6])).toBe(true);
    expect(planKernelDepthPyramidComputeBatches(p101).map((b) => b.mips)).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6],
    ]);

    // Tail batches of 1, 2, 3, 4 mips via mipLevelLimit 1..8
    const expectedSchedules: Readonly<Record<number, readonly (readonly number[])[]>> = {
      1: [[0]],
      2: [[0, 1]],
      3: [[0, 1, 2]],
      4: [[0, 1, 2, 3]],
      5: [[0, 1, 2, 3], [4]],
      6: [
        [0, 1, 2, 3],
        [4, 5],
      ],
      7: [
        [0, 1, 2, 3],
        [4, 5, 6],
      ],
      8: [
        [0, 1, 2, 3],
        [4, 5, 6, 7],
      ],
    };
    for (const [limitStr, expected] of Object.entries(expectedSchedules)) {
      const plan = buildKernelDepthPyramidPlan(1920, 1080, {
        paddedView: true,
        mipLevelLimit: Number(limitStr),
      });
      expect(planKernelDepthPyramidComputeBatches(plan).map((b) => b.mips)).toEqual(expected);
    }

    // Unpadded odd NPOT: 101x63 -> 50x31 -> 25x15 -> 12x7 -> 6x3 -> 3x1 -> 1x1
    // Must NEVER fuse across odd 31->15 / 25->12 / 3->1 boundaries requiring 3-texel footprints.
    const unpaddedOdd = buildKernelDepthPyramidPlan(101, 63, { paddedView: false });
    expect(canReduceDepthPyramidLdsStep(unpaddedOdd.levels[0], unpaddedOdd.levels[1])).toBe(false);
    expect(planKernelDepthPyramidComputeBatches(unpaddedOdd).map((b) => b.mipCount)).toEqual([
      1, 1, 1, 1, 1, 1,
    ]);

    // Unpadded mixed: 96x64 -> 48x32 -> 24x16 -> 12x8 -> 6x4 -> 3x2 -> 1x1
    // Fuses exact /2 segment [0..3], reduces 6x4->3x2 at mip 4, breaks before odd 3x2->1x1.
    const unpaddedMixed = buildKernelDepthPyramidPlan(96, 64, { paddedView: false });
    expect(planKernelDepthPyramidComputeBatches(unpaddedMixed).map((b) => b.mips)).toEqual([
      [0, 1, 2, 3],
      [4],
      [5],
    ]);
  });

  it('matches single-mip reference bit-for-bit across PoT, odd NPOT, rectangular 2x1->1x1 tails, and sky holes', () => {
    const cases: readonly { readonly w: number; readonly h: number; readonly padded: boolean }[] = [
      { w: 32, h: 32, padded: true },
      { w: 19, h: 13, padded: true }, // odd NPOT -> mip0 16x8 -> 8x4 -> 4x2 -> 2x1 -> 1x1 (5 mips: [4, 1])
      { w: 35, h: 11, padded: true }, // extreme aspect odd NPOT -> 32x8 -> 16x4 -> 8x2 -> 4x1 -> 2x1 -> 1x1 (6 mips: [4, 2])
      { w: 17, h: 9, padded: false }, // unpadded odd -> 8x4 -> 4x2 -> 2x1 -> 1x1 (4 mips: [4])
      { w: 23, h: 15, padded: false }, // unpadded odd -> 11x7 -> 5x3 -> 2x1 -> 1x1 (breaks cleanly)
    ];

    for (const c of cases) {
      const srcDepth = new Float32Array(c.w * c.h);
      for (let y = 0; y < c.h; y++) {
        for (let x = 0; x < c.w; x++) {
          // Include sky holes (0.0) on odd right/bottom edges and interior to test conservative bounds.
          if ((x === c.w - 1 && y === c.h - 1) || (x * 7 + y * 13) % 19 === 0) {
            srcDepth[y * c.w + x] = 0.0;
          } else {
            srcDepth[y * c.w + x] = 0.05 + ((x * 31 + y * 17) % 900) / 1000;
          }
        }
      }
      const plan = buildKernelDepthPyramidPlan(c.w, c.h, { paddedView: c.padded });
      for (const furthest of [true, false]) {
        const ref = simulateSingleMipReference(srcDepth, c.w, c.h, plan, furthest, 0.1, 1000);
        const batched = simulateBatched4MipLds(srcDepth, c.w, c.h, plan, furthest, 0.1, 1000);
        expect(batched.length).toBe(ref.length);
        for (let m = 0; m < ref.length; m++) {
          expect(
            Array.from(batched[m] as Float32Array),
            `${c.w}x${c.h} padded=${c.padded} furthest=${furthest} mip=${m}`,
          ).toEqual(Array.from(ref[m] as Float32Array));
        }
      }
    }
  });

  it('emits 4-mip batched compute passes, preserves ctx.options.when on every pass, and keeps fragment fallback intact', () => {
    const { assets, registered, destroyed } = createMockAssets();
    const shaders = createKernelDepthPyramidShaders(assets, true, true, true).unwrap();
    expect(shaders.seedFurthestBatchCompute).toBeDefined();
    expect(shaders.seedClosestBatchCompute).toBeDefined();
    expect(shaders.reduceFurthestBatch4Compute).toBeDefined();
    expect(shaders.reduceClosestBatch4Compute).toBeDefined();

    // 1. 1920x1080 full chain (11 mips) -> 3 compute passes: [0..3], [4..7], [8..10]
    let allowHzb = true;
    const frame = makeFrame(1920, 1080, false);
    const { builder, computePasses } = createRecordingGraphBuilder(frame);
    const depth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
    const out = addKernelDepthPyramidPasses(builder, {
      depth,
      depthSampleCount: 1,
      width: 1920,
      height: 1080,
      paddedView: true,
      supportsCompute: true,
      supportsStorageTexture: true,
      shaders,
      when: () => allowHzb,
    }).unwrap();

    expect(out.execution).toBe('compute');
    expect(out.plan.mipLevelCount).toBe(11);
    expect(computePasses.map((p) => p.name)).toEqual(['hzb-seed', 'hzb-reduce-4', 'hzb-reduce-8']);
    expect(computePasses.map((p) => p.textureWrites.map((v) => v.baseMipLevel))).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8, 9, 10],
    ]);
    expect(computePasses[0]?.dispatches[0]).toEqual({
      shader: shaders.seedFurthestBatchCompute?.batch4,
      x: 128,
      y: 128,
      z: 1,
    });
    expect(computePasses[1]?.dispatches[0]).toEqual({
      shader: shaders.reduceFurthestBatch4Compute?.batch4,
      x: 8,
      y: 8,
      z: 1,
    });
    expect(computePasses[2]?.dispatches[0]).toEqual({
      shader: shaders.reduceFurthestBatch4Compute?.batch3,
      x: 1,
      y: 1,
      z: 1,
    });

    // Verify ctx.options.when is preserved on EVERY compute pass and respects compositeOnly!
    for (const pass of computePasses) {
      expect(pass.when).toBeDefined();
      allowHzb = true;
      expect(pass.when?.(makeFrame(1920, 1080, false))).toBe(true);
      expect(pass.when?.(makeFrame(1920, 1080, true))).toBe(false);
      allowHzb = false;
      expect(pass.when?.(makeFrame(1920, 1080, false))).toBe(false);
    }

    // 2. Closest HZB also batches 4 mips + tail 2 mips (6 mips -> 2 passes)
    const closestRec = createRecordingGraphBuilder(makeFrame(1920, 1080, false));
    const closestDepth = closestRec.builder
      .createTexture('scene-depth', { format: 'depth32float' })
      .unwrap();
    addKernelDepthPyramidPasses(closestRec.builder, {
      depth: closestDepth,
      reduction: 'closest',
      width: 1920,
      height: 1080,
      mipLevelLimit: 6,
      supportsCompute: true,
      supportsStorageTexture: true,
      shaders,
    }).unwrap();
    expect(closestRec.computePasses.map((p) => p.name)).toEqual([
      'hzb-closest-seed',
      'hzb-closest-reduce-4',
    ]);
    expect(closestRec.computePasses[0]?.dispatches[0]?.shader).toBe(
      shaders.seedClosestBatchCompute?.batch4,
    );
    expect(closestRec.computePasses[1]?.dispatches[0]?.shader).toBe(
      shaders.reduceClosestBatch4Compute?.batch2,
    );

    // 3. WebGL2 / non-compute fallback remains intact
    const fragRec = createRecordingGraphBuilder(makeFrame(64, 64, false));
    const fragDepth = fragRec.builder
      .createTexture('scene-depth', { format: 'depth32float' })
      .unwrap();
    const fragOut = addKernelDepthPyramidPasses(fragRec.builder, {
      depth: fragDepth,
      width: 64,
      height: 64,
      mipLevelLimit: 4,
      supportsCompute: false,
      supportsStorageTexture: false,
      shaders,
    }).unwrap();
    expect(fragOut.execution).toBe('fragment');
    expect(fragRec.computePasses).toHaveLength(0);
    expect(fragRec.rasterPassNames).toEqual([
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-2',
      'hzb-reduce-3',
    ]);
    expect(fragRec.copyPassNames).toEqual(['hzb-reduce-1-publish', 'hzb-reduce-3-publish']);

    // 4. Every registered shader is cleanly destroyed with no duplicate destroy calls
    shaders.dispose?.();
    expect(destroyed.length).toBe(registered.length);
    expect(new Set(destroyed).size).toBe(registered.length);
  });
});
