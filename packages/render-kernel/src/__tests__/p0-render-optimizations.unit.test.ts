import { describe, expect, it } from 'vitest';
import { DRAW_FLAG_DYNAMIC_ONLY, DRAW_FLAG_STATIC_ONLY } from '../command-stream.js';
import type { MaterialId, MeshId } from '../handles.js';
import {
  BLOOM_LEVEL_COUNT,
  computeBloomStageWeights,
  createBloomBlurUboBank,
  updateBloomBlurParams,
} from '../pipeline/bloom-kernels.js';
import { kernelMat4Ortho } from '../pipeline/math.js';
import {
  MOTION_BLUR_TILE_COUNT,
  MOTION_BLUR_TILE_GRID_DIM,
  MOTION_BLUR_UBO_FLOATS,
  packMotionBlurUniform,
} from '../pipeline/motion-blur.js';
import {
  admitStaticShadowAtlas,
  ChangedShadowBoundsTracker,
  DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
  DEFAULT_STATIC_SHADOW_SETTLE_FRAMES,
  directionalCascadeDue,
  extractFrustumPlanes,
  KernelShadowCacheController,
} from '../pipeline/shadow-cache.js';
import type { KernelStandardCameraInput } from '../pipeline/types.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_STATIC, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import { KernelSceneObjects } from '../scene-objects.js';

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeOrthoVp(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Float32Array {
  const out = new Float32Array(16);
  kernelMat4Ortho(left, right, bottom, top, near, far, out);
  return out;
}

describe('P0-2: CSM cascade cadence, static/dynamic shadow cache, and changed-bounds invalidation', () => {
  it('staggers far cascades on 2^c periods so at most one far cascade is due per frame', () => {
    for (let frame = 0; frame < 32; frame++) {
      expect(directionalCascadeDue(0, frame)).toBe(true);
      let farDue = 0;
      for (let c = 1; c < 4; c++) {
        if (directionalCascadeDue(c, frame)) farDue += 1;
      }
      expect(farDue).toBeLessThanOrEqual(1);
    }
    // Exact schedule: c1 on odd frames (1,3,5,7), c2 on 2,6,10, c3 on 4,12
    expect([0, 1, 2, 3, 4, 5, 6].map((f) => directionalCascadeDue(1, f))).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
    expect([0, 1, 2, 3, 4, 5, 6].map((f) => directionalCascadeDue(2, f))).toEqual([
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ]);
    expect([0, 1, 2, 3, 4, 5, 6].map((f) => directionalCascadeDue(3, f))).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  it('enforces floor(budget / 2) replacement headroom for static shadow atlas admission', () => {
    // 2048x2048 D32F = 16 MiB <= 32 MiB headroom (64 MiB default budget)
    const ok2k = admitStaticShadowAtlas(2048, 2048, 4, DEFAULT_STATIC_SHADOW_BUDGET_BYTES);
    expect(ok2k.admitted).toBe(true);
    expect(ok2k.bytes).toBe(16 * 1024 * 1024);

    // 4096x4096 D32F = 64 MiB > 32 MiB headroom -> rejected
    const reject4k = admitStaticShadowAtlas(4096, 4096, 4, DEFAULT_STATIC_SHADOW_BUDGET_BYTES);
    expect(reject4k.admitted).toBe(false);

    // Tight iOS/mobile 16 MiB budget -> 8 MiB headroom rejects 2048x2048 D32F (16 MiB)
    const tight = admitStaticShadowAtlas(2048, 2048, 4, 16 * 1024 * 1024);
    expect(tight.admitted).toBe(false);
    // 1024x1024 D32F = 4 MiB <= 8 MiB headroom -> admitted
    const tight1k = admitStaticShadowAtlas(1024, 1024, 4, 16 * 1024 * 1024);
    expect(tight1k.admitted).toBe(true);
  });

  it('invalidates only shadow slots whose frustum intersects changed shadow caster bounds', () => {
    const ctrl = new KernelShadowCacheController();
    // Slot 0 covers X in [-10, 10], Y in [-10, 10], Z in [-10, 10]
    // Slot 1 covers X in [90, 110], Y in [-10, 10], Z in [-10, 10]
    const vp0 = makeOrthoVp(-10, 10, -10, 10, -10, 10);
    const vp1 = makeOrthoVp(90, 110, -10, 10, -10, 10);
    const masks = new Uint32Array([0xffff_ffff, 0xffff_ffff]);
    const staticChanges = new ChangedShadowBoundsTracker();
    const dynamicChanges = new ChangedShadowBoundsTracker();

    const baseInput = {
      hasShadowLight: true,
      shadowLightIdx: 0,
      dirCascadeCount: 2,
      slotCount: 2,
      atlasWidth: 1024,
      atlasHeight: 512,
      atlasValid: true,
      atlasRenderedOnce: true,
      staticAtlasValid: false,
      cascadeVps: [vp0, vp1],
      cascadeLayerMasks: masks,
      externalRev: undefined,
      internalRev: 0,
      skipShadowRender: false,
      allowStaticCache: true,
      staggerCascades: false,
      hasFeatureShadowDraws: false,
      staticCasterCount: 0,
      dynamicCasterCount: 2,
      staticChanges,
      dynamicChanges,
      staticBudgetBytes: DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
    };

    // Frame 0: cold first publication -> both slots dirty
    const f0 = ctrl.evaluate(baseInput);
    expect(f0.dirtySlotMask).toBe(0b11);
    expect(f0.clearFullAtlas).toBe(true);

    // Frame 1: dynamic caster moves at origin (inside slot 0, outside slot 1)
    dynamicChanges.recordBox(-1, -1, -1, 1, 1, 1);
    const f1 = ctrl.evaluate({ ...baseInput, internalRev: 1 });
    expect(f1.dirtySlotMask).toBe(0b01); // ONLY slot 0!
    expect(f1.clearFullAtlas).toBe(false);
    expect(ctrl.inspect().skippedSlots).toBe(1);

    // Frame 2: no movement -> full cache hit (0 dirty slots)
    dynamicChanges.reset();
    const f2 = ctrl.evaluate({ ...baseInput, internalRev: 1 });
    expect(f2.dirtySlotMask).toBe(0);
    expect(f2.renderShadowPass).toBe(false);
  });

  it('defers far cascades on staggered cadence and catches up stale cascades on quiet frames', () => {
    const ctrl = new KernelShadowCacheController();
    const vp0 = makeOrthoVp(-10, 10, -10, 10, -10, 10);
    const vp1 = makeOrthoVp(-50, 50, -50, 50, -50, 50);
    const vp2 = makeOrthoVp(-200, 200, -200, 200, -200, 200);
    const masks = new Uint32Array([0xffff_ffff, 0xffff_ffff, 0xffff_ffff]);
    const staticChanges = new ChangedShadowBoundsTracker();
    const dynamicChanges = new ChangedShadowBoundsTracker();

    const evalFrame = (rev: number, move: boolean) => {
      dynamicChanges.reset();
      if (move) dynamicChanges.recordBox(-1, -1, -1, 1, 1, 1);
      return ctrl.evaluate({
        hasShadowLight: true,
        shadowLightIdx: 0,
        dirCascadeCount: 3,
        slotCount: 3,
        atlasWidth: 1024,
        atlasHeight: 1024,
        atlasValid: true,
        atlasRenderedOnce: true,
        staticAtlasValid: false,
        cascadeVps: [vp0, vp1, vp2],
        cascadeLayerMasks: masks,
        externalRev: undefined,
        internalRev: rev,
        skipShadowRender: false,
        allowStaticCache: true,
        staggerCascades: true,
        hasFeatureShadowDraws: false,
        staticCasterCount: 0,
        dynamicCasterCount: 3,
        staticChanges,
        dynamicChanges,
        staticBudgetBytes: DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
      });
    };

    // Frame 0: initial full raster (cadenceFrame becomes 0)
    expect(evalFrame(0, false).dirtySlotMask).toBe(0b111);
    // Frame 1 (cadenceFrame=1): c0 + c1 due, c2 deferred (marked stale)
    const f1 = evalFrame(1, true);
    expect(f1.dirtySlotMask).toBe(0b011);
    expect(ctrl.inspect().slots[2]?.stale).toBe(true);
    // Frame 2 (cadenceFrame=2): quiet frame -> stale c2 catches up, c0 & c1 stay cached!
    const f2 = evalFrame(1, false);
    expect(f2.dirtySlotMask).toBe(0b100);
    expect(ctrl.inspect().slots[2]?.stale).toBe(false);
  });

  it('reuses static shadow layer on dynamic moves and applies 8-frame settle hysteresis after VP motion', () => {
    const ctrl = new KernelShadowCacheController();
    const vp0 = makeOrthoVp(-20, 20, -20, 20, -20, 20);
    const vpMoved = makeOrthoVp(-19, 21, -20, 20, -20, 20);
    const masks = new Uint32Array([0xffff_ffff]);
    const staticChanges = new ChangedShadowBoundsTracker();
    const dynamicChanges = new ChangedShadowBoundsTracker();

    const run = (vp: Float32Array, staticAtlasValid: boolean, rev: number, dynMove: boolean) => {
      staticChanges.reset();
      dynamicChanges.reset();
      if (dynMove) dynamicChanges.recordBox(-1, -1, -1, 1, 1, 1);
      return ctrl.evaluate({
        hasShadowLight: true,
        shadowLightIdx: 0,
        dirCascadeCount: 1,
        slotCount: 1,
        atlasWidth: 1024,
        atlasHeight: 1024,
        atlasValid: true,
        atlasRenderedOnce: true,
        staticAtlasValid,
        cascadeVps: [vp],
        cascadeLayerMasks: masks,
        externalRev: undefined,
        internalRev: rev,
        skipShadowRender: false,
        allowStaticCache: true,
        staggerCascades: false,
        hasFeatureShadowDraws: false,
        staticCasterCount: 10,
        dynamicCasterCount: 2,
        staticChanges,
        dynamicChanges,
        staticBudgetBytes: DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
      });
    };

    // Cold frame with static+dynamic casters -> static layer admitted & built
    const f0 = run(vp0, false, 0, false);
    expect(f0.useStaticLayer).toBe(true);
    expect(f0.staticDirtySlotMask).toBe(0b1);

    // Dynamic object moves -> static layer HIT (staticDirtySlotMask === 0), only dynamic overlay runs!
    const f1 = run(vp0, true, 1, true);
    expect(f1.useStaticLayer).toBe(true);
    expect(f1.staticDirtySlotMask).toBe(0);
    expect(f1.dirtySlotMask).toBe(0b1);

    // Camera/light moves -> PR #4979 8-frame settle hysteresis merges into 1 pass (useStaticLayer = false)
    const fMove = run(vpMoved, true, 1, false);
    expect(fMove.useStaticLayer).toBe(false);
    expect(fMove.dirtySlotMask).toBe(0b1);

    // Stay settled for DEFAULT_STATIC_SHADOW_SETTLE_FRAMES - 1 quiet frames -> still merged
    for (let i = 0; i < DEFAULT_STATIC_SHADOW_SETTLE_FRAMES - 1; i++) {
      expect(run(vpMoved, false, 1, false).useStaticLayer).toBe(false);
    }
    // On the 8th settled frame, static layer re-admits cleanly!
    const fSettled = run(vpMoved, false, 1, false);
    expect(fSettled.useStaticLayer).toBe(true);
    expect(fSettled.staticDirtySlotMask).toBe(0b1);
  });

  it('tracks static vs dynamic casters in KernelSceneObjects and demotes moved static casters with old+new bounds', () => {
    const objs = new KernelSceneObjects();
    const bounds = {
      boundsMin: [-1, -1, -1] as const,
      boundsMax: [1, 1, 1] as const,
    };
    const baseFlags = OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW;

    objs.begin();
    objs.update(
      {
        entityId: 1,
        meshKey: 'm',
        materialKey: 'mat',
        worldMatrix: translationMat4(0, 0, 0),
        mobility: 'static',
      },
      1 as MeshId,
      1 as MaterialId,
      bounds,
      baseFlags,
      2000,
      0,
      false,
    );
    objs.update(
      {
        entityId: 2,
        meshKey: 'm',
        materialKey: 'mat',
        worldMatrix: translationMat4(5, 0, 0),
      },
      1 as MeshId,
      1 as MaterialId,
      bounds,
      baseFlags,
      2000,
      0,
      false,
    );
    expect(objs.staticShadowCasters).toBe(1);
    expect(objs.dynamicShadowCasters).toBe(1);
    expect((objs.rows.get(1)?.objFlags ?? 0) & OBJ_FLAG_STATIC).toBe(OBJ_FLAG_STATIC);
    expect((objs.rows.get(2)?.objFlags ?? 0) & OBJ_FLAG_STATIC).toBe(0);

    // Clear trackers, then move static entity 1 from x=0 to x=100 -> demoted to dynamic,
    // AND both old (x=0) and new (x=100) boxes recorded!
    objs.staticShadowChanges.reset();
    objs.dynamicShadowChanges.reset();
    objs.begin();
    objs.update(
      {
        entityId: 1,
        meshKey: 'm',
        materialKey: 'mat',
        worldMatrix: translationMat4(100, 0, 0),
        mobility: 'static',
      },
      1 as MeshId,
      1 as MaterialId,
      bounds,
      baseFlags,
      2000,
      0,
      false,
    );
    expect(objs.staticShadowCasters).toBe(0);
    expect(objs.dynamicShadowCasters).toBe(2);
    expect((objs.rows.get(1)?.objFlags ?? 0) & OBJ_FLAG_STATIC).toBe(0);

    const planesOld = new Float32Array(24);
    const planesNew = new Float32Array(24);
    extractFrustumPlanes(makeOrthoVp(-5, 5, -5, 5, -5, 5), planesOld);
    extractFrustumPlanes(makeOrthoVp(95, 105, -5, 5, -5, 5), planesNew);
    expect(objs.staticShadowChanges.intersectsFrustum(planesOld)).toBe(true);
    expect(objs.dynamicShadowChanges.intersectsFrustum(planesNew)).toBe(true);
    expect(DRAW_FLAG_STATIC_ONLY).toBe(1 << 4);
    expect(DRAW_FLAG_DYNAMIC_ONLY).toBe(1 << 5);
  });
});

describe('P0-3: #5410 RGB11F coarse-to-fine Bloom weights and Motion Blur tile classification', () => {
  it('preserves exact normalized Three.js UnrealBloom weights for both rg11b10ufloat (packed) and rgba16float', () => {
    for (const packed of [false, true]) {
      for (const radius of [0, 0.25, 0.4, 0.75, 1.0]) {
        // Propagate unit-impulse per mip through the coarse-to-fine merge chain (level 4 -> 0)
        const effective = new Array<number>(BLOOM_LEVEL_COUNT).fill(0);
        for (let level = BLOOM_LEVEL_COUNT - 1; level >= 0; level--) {
          const { weight, coarserWeight } = computeBloomStageWeights(
            level,
            BLOOM_LEVEL_COUNT,
            radius,
            packed,
          );
          if (packed && level < BLOOM_LEVEL_COUNT - 1) {
            // Convex combination keeps intermediate rg11b10ufloat values strictly normalized
            expect(weight + coarserWeight).toBeCloseTo(1.0, 6);
          }
          for (let j = level + 1; j < BLOOM_LEVEL_COUNT; j++) {
            effective[j] = (effective[j] ?? 0) * coarserWeight;
          }
          effective[level] = weight;
        }
        for (let i = 0; i < BLOOM_LEVEL_COUNT; i++) {
          const factor = 1 - 0.2 * i;
          const expected = (factor * (1 - radius) + (1.2 - factor) * radius) / 3;
          expect(effective[i]).toBeCloseTo(expected, 5);
        }
      }
    }

    const bank = createBloomBlurUboBank();
    updateBloomBlurParams(bank, 0.4, true);
    expect(bank.horizF32[0]?.[3]).toBe(1);
    expect(bank.vertF32[4]?.[2]).toBe(0); // coarsest level has no coarser input
    expect((bank.vertF32[0]?.[1] ?? 0) + (bank.vertF32[0]?.[2] ?? 0)).toBeCloseTo(1.0, 6);
  });

  it('classifies moving objects into 16x16 screen tile bitmasks so static tiles fast-bypass', () => {
    const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const cam = {
      viewProj: vp,
      view: vp,
      proj: vp,
      position: [0, 0, 5] as const,
      near: 0.1,
      far: 100,
    } satisfies KernelStandardCameraInput;
    const out = new Float32Array(MOTION_BLUR_UBO_FLOATS);
    const tileMasksOffset = 40 + 32 * 8;
    const tileMasks = new Uint32Array(out.buffer, tileMasksOffset * 4, MOTION_BLUR_TILE_COUNT);

    // Static camera + 1 small moving object in top-left corner UV [0.02, 0.02]..[0.08, 0.08]
    packMotionBlurUniform(
      cam,
      {
        shutterAngle: 180,
        maxRadiusPixels: 8,
        sampleCount: 8,
        targetFps: 60,
        deltaSeconds: 1 / 60,
        prevViewProj: vp,
        movingObjects: [
          {
            boundsUv: [0.02, 0.02, 0.08, 0.08],
            velUv: [0.05, 0.0],
            depthRange: [0.5, 0.6],
          },
        ],
      },
      256,
      256,
      out,
    );

    // Camera stationary flag = 0
    expect(out[35]).toBe(0);
    // Tile (0,0) and adjacent padded tiles have bit 0 set
    expect((tileMasks[0] ?? 0) & 1).toBe(1);
    // Bottom-right tile (15,15) has mask === 0 -> static fast-bypass!
    expect(tileMasks[MOTION_BLUR_TILE_COUNT - 1]).toBe(0);
    // Vast majority of the 256 tiles are static (0)
    let activeTiles = 0;
    for (let t = 0; t < MOTION_BLUR_TILE_COUNT; t++) {
      if ((tileMasks[t] ?? 0) !== 0) activeTiles += 1;
    }
    expect(activeTiles).toBeGreaterThan(0);
    expect(activeTiles).toBeLessThan(MOTION_BLUR_TILE_GRID_DIM);

    // Moving camera sets params.w = 1
    const movedVp = new Float32Array(vp);
    movedVp[12] = 0.25;
    packMotionBlurUniform(
      cam,
      {
        shutterAngle: 180,
        maxRadiusPixels: 8,
        sampleCount: 8,
        targetFps: 60,
        deltaSeconds: 1 / 60,
        prevViewProj: movedVp,
        movingObjects: [],
      },
      256,
      256,
      out,
    );
    expect(out[35]).toBe(1);
  });
});
