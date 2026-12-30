import { describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  type ClusterLodAssetTables,
  ClusterLodController,
  resolveClusterLodConfig,
} from '../cluster-lod/index.js';
import type { DirectRowIndirectObjectInfo } from '../direct-row-indirect.js';
import type { BufferId, MeshId, SamplerId, TextureId } from '../kernel-primitives.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import { VirtualShadowMapController } from '../virtual-shadow-map/vsm-controller.js';
import { buildVsmCustomMaskedAdapterWgsl } from '../virtual-shadow-map/vsm-custom-raster.js';
import {
  appendSceneInvalidations,
  diffVsmClusterAdmission,
  projectSceneInvalidationsByLevel,
  VsmAdmissionChanges,
  vsmObjectIntersectsLevelXy,
} from '../virtual-shadow-map/vsm-invalidation.js';
import {
  computeConservativeLightPageRect,
  computeNearLayerVsmProjection,
  createVsmRetainedProjectionState,
  type VsmPageRect,
  type VsmProjectionResult,
} from '../virtual-shadow-map/vsm-math.js';
import {
  buildVsmCullClustersEmitWgsl,
  packVsmFrameUniform,
  VSM_FRAME_UNIFORM_BYTES,
} from '../virtual-shadow-map/vsm-page-wgsl.js';
import {
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
} from '../virtual-shadow-map/vsm-raster-projection-wgsl.js';
import {
  VSM_FRAME_FLAG_DIRTY_MIDDLE,
  VSM_FRAME_FLAG_DIRTY_NEAR,
  VSM_FRAME_FLAG_DIRTY_OUTER,
  VSM_MAX_INVALID_BOXES,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_SIZE,
  VSM_PAGE_TABLE_DIM,
  VSM_WINDOW_PAGES,
} from '../virtual-shadow-map/vsm-types.js';
import {
  createMockVsmAssetEnv,
  makeMockCamera,
  makeMockCasterFixtures,
} from './virtual-shadow-map-fixtures.js';

function makeSingleClusterAsset(): ClusterLodAssetTables {
  const clustersBytes = new Uint8Array(CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const dv = new DataView(clustersBytes.buffer);
  dv.setUint32(0, 0, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, 3, true);
  dv.setFloat32(16, 0, true);
  dv.setFloat32(20, 0, true);
  dv.setFloat32(24, 0, true);
  dv.setFloat32(28, 1.5, true);
  return {
    groupCount: 0,
    levelCount: 0,
    clusterCount: 1,
    inputCount: 0,
    vertexCount: 24,
    groupsBytes: new Uint8Array(0),
    levelsBytes: new Uint8Array(0),
    clustersBytes,
    inputsBytes: new Uint8Array(0),
    indices: new Uint32Array([0, 1, 2]),
    fallbackIndices: new Uint32Array([0, 1, 2]),
  };
}

function makeControllerFixture(count: number) {
  const env = createMockVsmAssetEnv(134_217_728);
  const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
  const vsm = new VirtualShadowMapController(env.kernel, env.assets);
  const fix = makeMockCasterFixtures(count);
  expect(clusterController.registerAsset(10 as MeshId, makeSingleClusterAsset()).ok).toBe(true);
  const input: Parameters<typeof vsm.prepareFrame>[0] = {
    options: {
      enabled: true,
      firstLevelExtent: 48,
      maxPhysicalPages: 1024,
      maxRasterWindows: 32,
      clipmapLevels: 3,
    },
    supportsCompute: true,
    deferredPath: true,
    isMsaa: false,
    hdrFormat: 'rgba16float' as GPUTextureFormat,
    viewWidth: 128,
    viewHeight: 128,
    camera: makeMockCamera(),
    lights: [
      {
        id: 1,
        kind: 'directional',
        direction: [-0.2, -0.9, -0.35],
        color: [1, 1, 1],
        intensity: 3,
        castShadow: true,
      },
    ],
    shadowLightIdx: 0,
    hasContactShadow: false,
    defaultWhiteTexture: 1 as TextureId,
    defaultMaterialSampler: 1 as SamplerId,
    rowToObjectId: fix.rowToObjectId,
    resolveObject: (id: number) => fix.objects.get(id),
    meshesById: fix.meshesById,
    materialsByKey: fix.materialsByKey,
    materialsById: fix.materialsById,
    materialMetaById: fix.materialMetaById,
    clusterController,
    clusterConfig: resolveClusterLodConfig(true),
  };
  return { env, fix, clusterController, vsm, input };
}

function projection(
  clipmapLevels: 2 | 3,
  cameraPos: readonly [number, number, number] = [0, 0, 0],
  lightDir: readonly [number, number, number] = [0, -1, 0],
  state = createVsmRetainedProjectionState(),
) {
  return computeNearLayerVsmProjection(
    {
      cameraPos,
      cameraForward: [0, 0, -1],
      lightDir,
      firstLevelExtent: 32,
      clipmapLevels,
      shadowDistance: 96,
    },
    state,
  );
}

// IEEE-754 float32 mirror of `vsmProjectToWindowClip` and `vsmProjectLevelScrollInvariant`.
const f32 = Math.fround;

function levelMatrixAndOrigin(proj: VsmProjectionResult, levelIdx: 0 | 1 | 2) {
  if (levelIdx === 0) {
    return {
      m: proj.lightVp,
      side: VSM_PAGE_TABLE_DIM,
      originX: proj.minPageX,
      originY: proj.maxPageY,
    };
  }
  if (levelIdx === 1) {
    return {
      m: proj.middleLightVp,
      side: VSM_PAGE_TABLE_DIM,
      originX: proj.middleMinPageX,
      originY: proj.middleMaxPageY,
    };
  }
  return {
    m: proj.coarseLightVp,
    side: proj.coarseSide,
    originX: proj.coarseMinPageX,
    originY: proj.coarseMaxPageY,
  };
}

function projectWindowClipScrollInvariantF32(
  proj: VsmProjectionResult,
  levelIdx: 0 | 1 | 2,
  winOriginPageX: number,
  winOriginPageYLocal: number,
  worldPos: readonly [number, number, number],
) {
  const { m, side, originX, originY } = levelMatrixAndOrigin(proj, levelIdx);
  const wx = f32(worldPos[0]);
  const wy = f32(worldPos[1]);
  const wz = f32(worldPos[2]);
  const rotX = f32(f32(f32(m[0] ?? 0) * wx + f32(m[4] ?? 0) * wy) + f32(m[8] ?? 0) * wz);
  const rotY = f32(f32(f32(m[1] ?? 0) * wx + f32(m[5] ?? 0) * wy) + f32(m[9] ?? 0) * wz);
  const rotZ = f32(f32(f32(m[2] ?? 0) * wx + f32(m[6] ?? 0) * wy) + f32(m[10] ?? 0) * wz);
  const ndcZ = Math.min(f32(rotZ + f32(m[14] ?? 0)), 1.0);
  const halfSide = f32(side * 0.5);
  const rotPageX = f32(rotX * halfSide);
  const rotPageY = f32(-rotY * halfSide);
  const iPageX = Math.floor(rotPageX) | 0;
  const iPageY = Math.floor(rotPageY) | 0;
  const fracSubpxX = Math.round(f32(rotPageX - Math.floor(rotPageX)) * 32768.0) | 0;
  const fracSubpxY = Math.round(f32(rotPageY - Math.floor(rotPageY)) * 32768.0) | 0;
  const winGlobalX = (originX + winOriginPageX) | 0;
  const winGlobalY = (winOriginPageYLocal - originY) | 0;
  const relX = (iPageX - winGlobalX) | 0;
  const relY = (iPageY - winGlobalY) | 0;
  const halfWin = VSM_WINDOW_PAGES / 2;
  const subpxToPage = f32(1.0 / 32768.0);
  const pageToNdc = f32(2.0 / VSM_WINDOW_PAGES);
  const winNdcX = f32(f32(f32(relX - halfWin) + f32(f32(fracSubpxX) * subpxToPage)) * pageToNdc);
  const winNdcY = f32(f32(f32(halfWin - relY) - f32(f32(fracSubpxY) * subpxToPage)) * pageToNdc);
  const fbX = f32(f32(f32(winNdcX * 0.5) + 0.5) * f32(VSM_WINDOW_PAGES * VSM_PAGE_SIZE));
  const fbY = f32(f32(0.5 - f32(winNdcY * 0.5)) * f32(VSM_WINDOW_PAGES * VSM_PAGE_SIZE));
  return { winNdcX, winNdcY, ndcZ, fbX, fbY };
}

function projectWindowClipLegacyMatrixF32(
  proj: VsmProjectionResult,
  levelIdx: 0 | 1 | 2,
  winOriginPageX: number,
  winOriginPageYLocal: number,
  worldPos: readonly [number, number, number],
) {
  const { m, side } = levelMatrixAndOrigin(proj, levelIdx);
  const wx = f32(worldPos[0]);
  const wy = f32(worldPos[1]);
  const wz = f32(worldPos[2]);
  const clipX = f32(
    f32(f32(f32(m[0] ?? 0) * wx + f32(m[4] ?? 0) * wy) + f32(m[8] ?? 0) * wz) + f32(m[12] ?? 0),
  );
  const clipY = f32(
    f32(f32(f32(m[1] ?? 0) * wx + f32(m[5] ?? 0) * wy) + f32(m[9] ?? 0) * wz) + f32(m[13] ?? 0),
  );
  const fullUvX = f32(f32(clipX * 0.5) + 0.5);
  const fullUvY = f32(0.5 - f32(clipY * 0.5));
  const winUvX = f32(f32(f32(fullUvX * f32(side)) - f32(winOriginPageX)) * f32(1.0 / 8.0));
  const winUvY = f32(f32(f32(fullUvY * f32(side)) - f32(winOriginPageYLocal)) * f32(1.0 / 8.0));
  const winNdcX = f32(f32(winUvX * 2.0) - 1.0);
  const winNdcY = f32(1.0 - f32(winUvY * 2.0));
  const fbX = f32(f32(f32(winNdcX * 0.5) + 0.5) * f32(VSM_WINDOW_PAGES * VSM_PAGE_SIZE));
  const fbY = f32(f32(0.5 - f32(winNdcY * 0.5)) * f32(VSM_WINDOW_PAGES * VSM_PAGE_SIZE));
  return { fbX, fbY };
}

function projectLevelReceiverScrollInvariantF32(
  proj: VsmProjectionResult,
  levelIdx: 0 | 1 | 2,
  worldPos: readonly [number, number, number],
) {
  const { m, side, originX, originY } = levelMatrixAndOrigin(proj, levelIdx);
  const wx = f32(worldPos[0]);
  const wy = f32(worldPos[1]);
  const wz = f32(worldPos[2]);
  const rotX = f32(f32(f32(m[0] ?? 0) * wx + f32(m[4] ?? 0) * wy) + f32(m[8] ?? 0) * wz);
  const rotY = f32(f32(f32(m[1] ?? 0) * wx + f32(m[5] ?? 0) * wy) + f32(m[9] ?? 0) * wz);
  const rotZ = f32(f32(f32(m[2] ?? 0) * wx + f32(m[6] ?? 0) * wy) + f32(m[10] ?? 0) * wz);
  const halfSide = f32(side * 0.5);
  const rotPageX = f32(rotX * halfSide);
  const rotPageY = f32(-rotY * halfSide);
  const iPageX = Math.floor(rotPageX) | 0;
  const iPageY = Math.floor(rotPageY) | 0;
  const fracX = f32(rotPageX - f32(iPageX));
  const fracY = f32(rotPageY - f32(iPageY));
  const relX = (iPageX - originX) | 0;
  const relY = (iPageY + originY) | 0;
  const levelPageX = f32(f32(relX) + fracX);
  const levelPageY = f32(f32(relY) + fracY);
  const uvX = f32(levelPageX * f32(1.0 / side));
  const uvY = f32(levelPageY * f32(1.0 / side));
  const ndcZ = f32(rotZ + f32(m[14] ?? 0));
  return { relX, relY, fracX, fracY, levelPageX, levelPageY, uvX, uvY, ndcZ };
}

describe('VSM clipmap per-level invalidation budgets & scroll-invariant projection', () => {
  it.each([2, 3] as const)('preserves old and new caster rectangles in a %i-level table', (n) => {
    const p = projection(n);
    const boxes: number[] = [];
    const flags: boolean[] = [];
    const expected: VsmPageRect[] = [];
    for (let i = 0; i < 128; i++) {
      const x = i - 64;
      const box = [x, -1, -3, x + 0.5, 0, 1] as const;
      const isStatic = i % 2 === 0;
      boxes.push(...box);
      flags.push(isStatic);
      const near = computeConservativeLightPageRect(...box, p.lightVp);
      if (near) expected.push({ ...near, isStatic });
      if (n === 3) {
        const middle = computeConservativeLightPageRect(...box, p.middleLightVp);
        if (middle) {
          expected.push({
            ...middle,
            minPageY: middle.minPageY + 128,
            maxPageY: middle.maxPageY + 128,
            isStatic,
          });
        }
      }
      const outer = computeConservativeLightPageRect(...box, p.coarseLightVp, 16);
      if (outer) {
        expected.push({
          minPageX: outer.minPageX >> 3,
          maxPageX: outer.maxPageX >> 3,
          minPageY: (outer.minPageY >> 3) + (n - 1) * 128,
          maxPageY: (outer.maxPageY >> 3) + (n - 1) * 128,
          isStatic,
        });
      }
    }
    const actual: VsmPageRect[] = [];
    appendSceneInvalidations(p, boxes, actual, flags);
    expect(actual).toStrictEqual(expected);

    const byLevel: [VsmPageRect[], VsmPageRect[], VsmPageRect[]] = [[], [], []];
    projectSceneInvalidationsByLevel(p, boxes, flags, byLevel);
    expect(byLevel[0].length + byLevel[1].length + byLevel[2].length).toBe(expected.length);
    if (n === 2) expect(byLevel[1]).toHaveLength(0);
  });

  it.each([
    2, 3,
  ] as const)('keeps over-128 outer-edge admission churn partial and isolates per-level overflow with %i levels', (n) => {
    const p = projection(n);
    const changes = new VsmAdmissionChanges();
    const min = [-1, 0, -1] as const;
    const max = [1, 1, 1] as const;
    // Pick a footprint outside the fine layers, still inside the outer layer.
    const x = Array.from({ length: 256 }, (_, i) => i).find((value) => {
      const box = [value, 0, -1, value + 1, 1, 1] as const;
      return (
        !computeConservativeLightPageRect(...box, p.lightVp) &&
        (n === 2 || !computeConservativeLightPageRect(...box, p.middleLightVp)) &&
        computeConservativeLightPageRect(...box, p.coarseLightVp, 16)
      );
    });
    if (x === undefined) throw new Error('Missing outer-only test position');

    // 186 outer-edge boxes exceed the old 128-box limit yet remain partial with zero level wipes.
    for (let i = 0; i < 186; i++) {
      expect(changes.add(p, 7, [x, 0, -1], [x + 1, 1, 1])).toBe(true);
    }
    expect(changes.overflowMask(p, [0, 0, 0])).toBe(0);
    const partialRects: VsmPageRect[] = [];
    changes.appendTo(p, partialRects, 0);
    expect(partialRects).toHaveLength(186);
    expect(partialRects.every((r) => r.minPageY >= (n - 1) * 128)).toBe(true);

    // Adding more outer-edge boxes past VSM_MAX_INVALID_BOXES (256) marks ONLY outer dirty,
    // preserving a near-level rect without wiping near or middle.
    for (let i = 186; i < VSM_MAX_INVALID_BOXES + 32; i++) {
      expect(changes.add(p, 7, [x, 0, -1], [x + 1, 1, 1])).toBe(true);
    }
    expect(changes.add(p, 1, min, max)).toBe(true);
    const overflow = changes.overflowMask(p, [10, 0, 0]);
    expect(overflow).toBe(VSM_FRAME_FLAG_DIRTY_OUTER);
    const rects: VsmPageRect[] = [];
    changes.appendTo(p, rects, overflow);
    expect(rects).toHaveLength(1);
    expect(rects[0]?.maxPageY).toBeLessThan(128);
    expect(rects[0]?.isStatic).toBe(true);

    // Outer-only changes short-circuit once outer is already overflowed (never starving near/middle).
    for (let i = 0; i < VSM_MAX_INVALID_RECTS + 64; i++) {
      expect(changes.add(p, 2, [x, 0, -1], [x + 1, 1, 1])).toBe(true);
    }
    expect(changes.overflowMask(p, [0, 0, 0])).toBe(VSM_FRAME_FLAG_DIRTY_OUTER);

    changes.reset();
    expect(changes.overflowMask(p, [VSM_MAX_INVALID_BOXES, 0, 0])).toBe(0);
    expect(changes.changed).toBe(false);
    expect(changes.hasInvalidations).toBe(false);
  });

  it('bounds CPU scanning and the packed upload under dense 3-level saturation', () => {
    expect(VSM_MAX_INVALID_BOXES).toBe(256);
    expect(VSM_MAX_INVALID_RECTS).toBe(768);
    const p = projection(3);
    const changes = new VsmAdmissionChanges();
    const min = [-1, 0, -1] as const;
    const max = [1, 1, 1] as const;
    for (const bit of [1, 2, 4]) {
      for (let i = 0; i < VSM_MAX_INVALID_BOXES; i++) {
        expect(changes.add(p, bit, min, max)).toBe(true);
      }
    }
    const rects: VsmPageRect[] = [];
    changes.appendTo(p, rects, changes.overflowMask(p, [0, 0, 0]));
    expect(rects).toHaveLength(VSM_MAX_INVALID_RECTS);
    expect(changes.add(p, 7, min, max)).toBe(false);
    expect(changes.overflowMask(p, [1, 1, 1])).toBe(
      VSM_FRAME_FLAG_DIRTY_NEAR | VSM_FRAME_FLAG_DIRTY_MIDDLE | VSM_FRAME_FLAG_DIRTY_OUTER,
    );
  });

  it('packs exact scroll-invariant integer page origins into 448-byte VsmFrameUniform and eliminates sub-texel drift across small and >512-page scrolls', () => {
    expect(VSM_FRAME_UNIFORM_BYTES).toBe(448);
    const state = createVsmRetainedProjectionState();
    const lightDir = [-0.37, -0.84, -0.39] as const;
    const base = projection(3, [0, 0, 0], lightDir, state);

    // Verify exact integer origins in packed VsmFrameUniform words 104..109.
    const ubo = packVsmFrameUniform({
      lightVp: base.lightVp,
      coarse: base,
      worldPerTexel: base.worldPerTexel,
      depthSpan: base.depthSpan,
      constantBias: false,
      lightDir: base.lightDir,
      depthBias: 0.0005,
      normalBias: 0.01,
      filterMarginTexels: 2.5,
      maxPhysicalPages: 1024,
      maxRasterWindows: 64,
      frameIndex: 1,
      projectionGeneration: base.projectionGeneration,
      deltaPageX: 0,
      deltaPageY: 0,
      projectionReset: true,
      fullInvalidationReasonCode: 1,
      invalidRectCount: 0,
      regularCasterCount: 0,
      viewWidth: 160,
      viewHeight: 120,
      debugModeCode: 0,
      hasContactShadow: false,
      filterProfile: 2,
    });
    expect(ubo.byteLength).toBe(448);
    const i32 = new Int32Array(ubo.buffer, ubo.byteOffset, 112);
    expect([i32[104], i32[105], i32[106], i32[107], i32[108], i32[109]]).toEqual([
      base.minPageX,
      base.maxPageY,
      base.middleMinPageX,
      base.middleMaxPageY,
      base.coarseMinPageX,
      base.coarseMaxPageY,
    ]);

    // Extract orthonormal light-space X and Y axes from lightView to scroll exact page counts,
    // including small scrolls and large cumulative scrolls > 512 pages: (+223, +447) and (+600, +700).
    const lv = base.lightView;
    const axisX = [lv[0] ?? 1, lv[4] ?? 0, lv[8] ?? 0] as const;
    const axisY = [lv[1] ?? 0, lv[5] ?? 1, lv[9] ?? 0] as const;
    const scrollSpecs = [
      [0, 0],
      [1, -2],
      [-7, 5],
      [223, 447],
      [600, 700],
      [-650, 820],
    ] as const;

    const testVertices: readonly (readonly [number, number, number])[] = [
      [0.37, 1.23, -2.19],
      [-3.81, 0.42, 1.77],
      [6.14, 2.89, -5.63],
      [-11.45, -0.73, -8.28],
    ];

    let legacyDriftedCount = 0;

    for (const [scrollX, scrollY] of scrollSpecs) {
      // Place camera so the scrolled clipmap shifts by exact `(scrollX, scrollY)` near pages
      // around a static vertex shifted into the scrolled clipmap neighborhood, AND verify a
      // static vertex observed from two different windows/origins within the same generation.
      const camOffset: readonly [number, number, number] = [
        axisX[0] * scrollX * base.worldPerPage + axisY[0] * scrollY * base.worldPerPage,
        axisX[1] * scrollX * base.worldPerPage + axisY[1] * scrollY * base.worldPerPage,
        axisX[2] * scrollX * base.worldPerPage + axisY[2] * scrollY * base.worldPerPage,
      ];
      // Use a fresh copy of state per scroll offset so all share generation 1 (same cachedCenterZ).
      const scrollState = createVsmRetainedProjectionState();
      projection(3, [0, 0, 0], lightDir, scrollState);
      const scrolledA = projection(3, camOffset, lightDir, scrollState);
      expect(scrolledA.resetReason).toBeUndefined();
      expect(scrolledA.minPageX - base.minPageX).toBe(scrollX);
      expect(scrolledA.maxPageY - base.maxPageY).toBe(scrollY);

      // Step 3 more pages in X and -5 pages in Y so static vertices near `camOffset` stay inside
      // BOTH `scrolledA` and `scrolledB` clipmaps, shifting which `8x8` window & page hosts them!
      const camOffsetB: readonly [number, number, number] = [
        camOffset[0] + axisX[0] * 3 * base.worldPerPage - axisY[0] * 5 * base.worldPerPage,
        camOffset[1] + axisX[1] * 3 * base.worldPerPage - axisY[1] * 5 * base.worldPerPage,
        camOffset[2] + axisX[2] * 3 * base.worldPerPage - axisY[2] * 5 * base.worldPerPage,
      ];
      const scrolledB = projection(3, camOffsetB, lightDir, scrollState);
      expect(scrolledB.resetReason).toBeUndefined();

      for (const levelIdx of [0, 1, 2] as const) {
        for (const baseV of testVertices) {
          const v: readonly [number, number, number] = [
            baseV[0] + camOffset[0],
            baseV[1] + camOffset[1],
            baseV[2] + camOffset[2],
          ];
          const recvA = projectLevelReceiverScrollInvariantF32(scrolledA, levelIdx, v);
          const recvB = projectLevelReceiverScrollInvariantF32(scrolledB, levelIdx, v);
          // Receiver fractional page coordinate & depth must be bit-identical across scrolls!
          expect(recvA.fracX).toBe(recvB.fracX);
          expect(recvA.fracY).toBe(recvB.fracY);
          expect(recvA.ndcZ).toBe(recvB.ndcZ);

          // Integer page coordinate shifts by the exact clipmap origin delta.
          const origA = levelMatrixAndOrigin(scrolledA, levelIdx);
          const origB = levelMatrixAndOrigin(scrolledB, levelIdx);
          expect(recvB.relX - recvA.relX).toBe(origA.originX - origB.originX);
          expect(recvB.relY - recvA.relY).toBe(origB.originY - origA.originY);

          // Pick the 8x8 raster window containing the vertex in each scrolled frame.
          const winAX = Math.floor(recvA.relX / VSM_WINDOW_PAGES) * VSM_WINDOW_PAGES;
          const winAY = Math.floor(recvA.relY / VSM_WINDOW_PAGES) * VSM_WINDOW_PAGES;
          const winBX = Math.floor(recvB.relX / VSM_WINDOW_PAGES) * VSM_WINDOW_PAGES;
          const winBY = Math.floor(recvB.relY / VSM_WINDOW_PAGES) * VSM_WINDOW_PAGES;

          const rastA = projectWindowClipScrollInvariantF32(scrolledA, levelIdx, winAX, winAY, v);
          const rastB = projectWindowClipScrollInvariantF32(scrolledB, levelIdx, winBX, winBY, v);

          // Exact integer-page shift in 1024x1024 window pixel coordinates -> 0 subpixel drift!
          const localTexelAX = rastA.fbX - (recvA.relX - winAX) * VSM_PAGE_SIZE;
          const localTexelAY = rastA.fbY - (recvA.relY - winAY) * VSM_PAGE_SIZE;
          const localTexelBX = rastB.fbX - (recvB.relX - winBX) * VSM_PAGE_SIZE;
          const localTexelBY = rastB.fbY - (recvB.relY - winBY) * VSM_PAGE_SIZE;
          expect(localTexelAX).toBe(localTexelBX);
          expect(localTexelAY).toBe(localTexelBY);
          expect(rastA.ndcZ).toBe(rastB.ndcZ);

          // Discriminating check: prove the legacy matrix-baked path DOES drift on large scrolls.
          const legA = projectWindowClipLegacyMatrixF32(scrolledA, levelIdx, winAX, winAY, v);
          const legB = projectWindowClipLegacyMatrixF32(scrolledB, levelIdx, winBX, winBY, v);
          const legLocalAX = legA.fbX - (recvA.relX - winAX) * VSM_PAGE_SIZE;
          const legLocalBX = legB.fbX - (recvB.relX - winBX) * VSM_PAGE_SIZE;
          if (Math.abs(legLocalAX - legLocalBX) > 1e-4) {
            legacyDriftedCount++;
          }
        }
      }
    }

    expect(legacyDriftedCount).toBeGreaterThan(0);
  });

  it('retains clusterLevelMasks across mixed <-> non-mixed transitions and preserves full fallbacks & abort rollback', () => {
    const { fix, input, vsm, clusterController } = makeControllerFixture(5);
    const prepare = (ids: number[], maxShadowInstances = 2, target = 3) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        rowToObjectId: ids,
        clusterConfig: resolveClusterLodConfig({
          maxShadowInstances,
          shadowTargetPixelsPerEdge: target,
        }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected active VSM plan');
      return plan.diagnostics;
    };

    // Start non-mixed (2 <= maxShadowInstances=2), then cross into mixed (3 > 2) and back.
    const cold = prepare([1, 2], 2);
    vsm.commitPreparedFrame();

    // Crossing mixed: false -> true with identical admitted set [1, 2] stays cached with 0 rects.
    expect(prepare([1, 2, 3], 2)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      resetReason: null,
      projectionGeneration: cold.projectionGeneration,
      invalidRectCount: 0,
    });
    vsm.commitPreparedFrame();

    // Row reordering at constant cap=2 keeps [1, 2] admitted with 0 rects (Sticky-NewOnly).
    expect(prepare([3, 1, 2], 2)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      invalidRectCount: 0,
    });
    vsm.commitPreparedFrame();

    // Raising cap 2 -> 3 (mixed: true -> false) promotes caster 3 with 3 local rects,
    // and discardPreparedFrame restores prior committed state cleanly.
    expect(prepare([1, 2, 3], 3)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      resetReason: null,
      projectionGeneration: cold.projectionGeneration,
      invalidRectCount: 3,
    });
    vsm.discardPreparedFrame();
    expect(prepare([1, 2, 3], 2)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      invalidRectCount: 0,
    });
    vsm.commitPreparedFrame();

    // Commit promotion [1, 2, 3] (non-mixed), then demote 3 -> 2 (non-mixed -> mixed).
    expect(prepare([1, 2, 3], 3).invalidRectCount).toBe(3);
    vsm.commitPreparedFrame();
    expect(prepare([1, 2, 3], 2)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      invalidRectCount: 3,
    });
    vsm.commitPreparedFrame();

    // Non-finite bounds on a demoted caster still fall back to full invalidation.
    const obj2 = fix.objects.get(2);
    if (!obj2) throw new Error('Expected object 2');
    fix.objects.set(2, { ...obj2, localBoundsMax: [Number.NaN, 1, 1] });
    expect(prepare([1, 2, 3], 1).resetReason).toBe('config-changed');
    vsm.discardPreparedFrame();
    fix.objects.set(2, obj2);

    // Missing outgoing admitted caster still falls back to full invalidation.
    fix.objects.delete(2);
    expect(prepare([1, 3], 2).resetReason).toBe('config-changed');
    vsm.commitPreparedFrame();

    // Config target change still falls back to full invalidation.
    expect(prepare([1, 3], 2, 4).resetReason).toBe('config-changed');
    vsm.commitPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it.each([
    { bit: 1, flag: VSM_FRAME_FLAG_DIRTY_NEAR, row: 0 },
    { bit: 2, flag: VSM_FRAME_FLAG_DIRTY_MIDDLE, row: 1 },
    { bit: 4, flag: VSM_FRAME_FLAG_DIRTY_OUTER, row: 2 },
  ])('isolates over-128 partial and over-256 overflow admission churn to clipmap $row without wiping sibling levels', ({
    bit,
    flag,
    row,
  }) => {
    const total = 270;
    const { env, fix, input, vsm, clusterController } = makeControllerFixture(total + 1);
    const anchorId = total + 1;
    for (const [id, obj] of fix.objects) {
      fix.objects.set(id, { ...obj, layerMask: id === anchorId ? 7 ^ bit : bit });
    }
    const prepare = (ids: number[], maxShadowInstances = total) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        lights: input.lights?.map((l) => ({ ...l, shadowCascadeLayerMasks: [1, 2, 4] })),
        rowToObjectId: [...ids, anchorId],
        clusterConfig: resolveClusterLodConfig({ maxShadowInstances }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected active VSM plan');
      return plan;
    };
    const ids = Array.from({ length: total }, (_, i) => i + 1);
    const first = prepare(ids, total);
    vsm.commitPreparedFrame();

    // Demoting 186 interior casters (> old 128 cap, <= new 256 cap) stays strictly partial.
    const partial = prepare(ids, total - 186);
    expect(partial.diagnostics).toMatchObject({
      fullLayerInvalidated: false,
      dirtyLevelMask: 0,
      projectionGeneration: first.diagnostics.projectionGeneration,
      invalidRectCount: 186,
    });
    const partialRects = new Uint32Array(
      env.writes.get(partial.invalidRectsBuffer)?.buffer ?? new ArrayBuffer(0),
    );
    expect((partialRects[0] ?? 0) >>> 31).toBe(1);
    expect((partialRects[1] ?? 0) >>> 7).toBe(row);
    expect((partialRects[3] ?? 0) >>> 7).toBe(row);
    vsm.discardPreparedFrame();

    // Demoting 260 interior casters (> 256 cap) marks ONLY this level dirty while preserving
    // 10 scene boxes on the 2 clean sibling levels (20 rects) and surviving discard + retry.
    for (let i = 0; i < 10; i++) vsm.recordInvalidatedWorldBounds(-1, 0, -1, 1, 1, 1);
    for (let n = 0; n < 2; n++) {
      const next = prepare(ids, total - 260);
      expect(next.diagnostics).toMatchObject({
        fullLayerInvalidated: false,
        dirtyLevelMask: flag,
        projectionGeneration: first.diagnostics.projectionGeneration,
        invalidRectCount: 20,
      });
      const words = new Uint32Array(
        env.writes.get(next.frameUniformBuffer)?.buffer ?? new ArrayBuffer(0),
      );
      expect((words[47] ?? 0) & 19).toBe(flag);
      if (n === 0) vsm.discardPreparedFrame();
    }
    vsm.commitPreparedFrame();
    // Reordering at constant cap=10 produces 0 invalidations under Sticky-NewOnly.
    expect(prepare(ids.slice().reverse(), total - 260).diagnostics).toMatchObject({
      dirtyLevelMask: 0,
      invalidRectCount: 0,
    });
    vsm.commitPreparedFrame();

    // Raising cap by 130 promotes 130 interior casters strictly partially on this level only.
    const promoted = prepare(ids, total - 130);
    expect(promoted.diagnostics).toMatchObject({
      fullLayerInvalidated: false,
      dirtyLevelMask: 0,
      projectionGeneration: first.diagnostics.projectionGeneration,
      invalidRectCount: 130,
    });
    vsm.commitPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });
});

function buildCorridorCasters(template: DirectRowIndirectObjectInfo) {
  const objects = new Map<number, DirectRowIndirectObjectInfo>();
  const ids: number[] = [];
  let nextId = 1;
  for (let gx = -120; gx <= 200; gx += 4) {
    const density = (gx > -40 && gx < 45) || (gx > 95 && gx < 160) ? 13 : 3;
    for (let j = 0; j < density; j++) {
      const gz = -52 + j * (104 / Math.max(1, density - 1));
      const id = nextId++;
      objects.set(id, {
        ...template,
        objectId: id,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
        world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, gx, 1.0, gz, 1]),
      });
      ids.push(id);
    }
  }
  return { objects, ids };
}

function corridorCameraPosition(frame: number): readonly [number, number, number] {
  const t = frame / 575;
  const camX =
    t < 0.45
      ? (t / 0.45) * 110
      : t < 0.7
        ? 110 - ((t - 0.45) / 0.25) * 70
        : 40 + ((t - 0.7) / 0.3) * 110;
  return [camX, 4, Math.sin(t * Math.PI * 3) * 12];
}

describe('VSM Sticky-NewOnly admission, per-level XY filter, and decoupled raster draw uniforms', () => {
  it('maintains 0 interior switches and 0 cached-page admission rects across a 576-frame cap-256 scroll + reversal corridor', () => {
    const { fix, input, vsm, clusterController } = makeControllerFixture(1);
    const template = fix.objects.get(1);
    if (!template) throw new Error('Missing caster template');
    const { objects, ids } = buildCorridorCasters(template);

    const runCorridorFrame = (camPos: readonly [number, number, number]) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        options: {
          enabled: true,
          firstLevelExtent: 32,
          clipmapLevels: 3,
          maxPhysicalPages: 4096,
          maxRasterWindows: 128,
        },
        camera: { ...makeMockCamera(), position: camPos },
        lights: [
          {
            id: 1,
            kind: 'directional',
            direction: [0.195, -0.89, -0.412],
            color: [1, 1, 1],
            intensity: 17.5,
            castShadow: true,
            shadowDistance: 47,
          },
        ],
        rowToObjectId: ids,
        resolveObject: (id) => objects.get(id),
        clusterConfig: resolveClusterLodConfig({
          maxShadowInstances: 256,
          shadowTargetPixelsPerEdge: 3,
        }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected active VSM plan');
      vsm.commitPreparedFrame();
      return plan;
    };

    let totalRects = 0;
    let fullAfterCold = 0;
    let minCandidates = Number.POSITIVE_INFINITY;
    let maxCandidates = 0;
    let totalOuterInst = 0;
    let totalNearInst = 0;

    for (let f = 0; f < 576; f++) {
      const plan = runCorridorFrame(corridorCameraPosition(f));
      const outer = plan.diagnostics.clusterAdmission?.find((a) => a.view === 'vsm-outer-2');
      const near = plan.diagnostics.clusterAdmission?.find((a) => a.view === 'vsm-near-0');
      const outerTotal = (outer?.admitted ?? 0) + (outer?.fallbackOnly ?? 0);
      minCandidates = Math.min(minCandidates, outerTotal);
      maxCandidates = Math.max(maxCandidates, outerTotal);
      expect(outer?.admitted ?? 0).toBeLessThanOrEqual(256);
      totalOuterInst += outer?.admitted ?? 0;
      totalNearInst += near?.admitted ?? 0;
      if (f > 0) {
        if (plan.diagnostics.fullLayerInvalidated) fullAfterCold++;
        totalRects += plan.diagnostics.invalidRectCount;
      }
    }

    expect(minCandidates).toBeLessThan(256);
    expect(maxCandidates).toBeGreaterThan(256);
    expect(fullAfterCold).toBe(0);
    expect(totalRects).toBe(0);
    // Part 2B per-level XY filter cuts >50% of near cluster instances while keeping outer intact.
    expect(1 - totalNearInst / Math.max(1, totalOuterInst)).toBeGreaterThan(0.5);

    // Unregistering the cluster asset in place invalidates the in-frustum casters switching cluster -> regular.
    clusterController.unregisterAsset(10 as MeshId);
    const afterUnreg = runCorridorFrame([150, 4, 0]);
    expect(
      afterUnreg.diagnostics.invalidRectCount > 0 ||
        afterUnreg.diagnostics.dirtyLevelMask !== 0 ||
        afterUnreg.diagnostics.fullLayerInvalidated,
    ).toBe(true);

    vsm.dispose();
    clusterController.dispose();
  });

  it('filters far-outer cluster instances from near/middle while preserving upstream +2500m sun-side casters and 0 regular leakage', () => {
    const { fix, input, vsm, clusterController } = makeControllerFixture(1);
    const template = fix.objects.get(1);
    if (!template) throw new Error('Missing caster template');
    const makePlaced = (
      id: number,
      x: number,
      y: number,
      z: number,
      frustumCulled = true,
      boundsMax: readonly [number, number, number] = [0.5, 0.5, 0.5],
    ): DirectRowIndirectObjectInfo => ({
      ...template,
      objectId: id,
      objFlags:
        OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | (frustumCulled ? OBJ_FLAG_FRUSTUM_CULLED : 0),
      localBoundsMax: boundsMax,
      world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]),
    });

    const objects = new Map<number, DirectRowIndirectObjectInfo>([
      [1, makePlaced(1, 0, 0, -4)],
      // +2500m upstream toward sun (lightDir = [0, -1, 0] -> light +Z is world +Y).
      [2, makePlaced(2, 0, 2500, -4)],
      // Outside near (+-16) and middle (+-48), inside outer (~+-58.75).
      [3, makePlaced(3, 55, 0, -4)],
      // Non-frustum-culled caster at X=+55 must never be filtered.
      [4, makePlaced(4, 55, 0, -4, false)],
      // Non-finite bounds caster must never be filtered.
      [5, makePlaced(5, 55, 0, -4, true, [Number.NaN, 0.5, 0.5])],
    ]);

    clusterController.beginFrame(true);
    const plan = vsm.prepareFrame({
      ...input,
      options: {
        enabled: true,
        firstLevelExtent: 32,
        clipmapLevels: 3,
        maxPhysicalPages: 4096,
        maxRasterWindows: 128,
      },
      camera: { ...makeMockCamera(), position: [0, 0, 0] },
      lights: [
        {
          id: 1,
          kind: 'directional',
          direction: [0, -1, 0],
          color: [1, 1, 1],
          intensity: 10,
          castShadow: true,
          shadowDistance: 47,
        },
      ],
      rowToObjectId: [1, 2, 3, 4, 5],
      resolveObject: (id) => objects.get(id),
      clusterConfig: resolveClusterLodConfig({ maxShadowInstances: 256 }),
    });
    clusterController.endFrame();
    if (!plan) throw new Error('Expected active VSM plan');
    vsm.commitPreparedFrame();

    const byView = Object.fromEntries(
      plan.clusterViews.map((cv) => [
        cv.viewKey,
        new Set(cv.draws.filter((d) => !d.fallbackOnly).map((d) => d.objectId)),
      ]),
    );
    // Upstream +2500m caster MUST remain in all three clipmap levels.
    expect(byView['vsm-outer-2']?.has(2)).toBe(true);
    expect(byView['vsm-middle-1']?.has(2)).toBe(true);
    expect(byView['vsm-near-0']?.has(2)).toBe(true);
    // Far-outer caster (id=3) is present in outer, filtered from near and middle.
    expect(byView['vsm-outer-2']?.has(3)).toBe(true);
    expect(byView['vsm-middle-1']?.has(3)).toBe(false);
    expect(byView['vsm-near-0']?.has(3)).toBe(false);
    // Non-frustum-culled (4) and non-finite (5) remain in all three levels.
    for (const id of [1, 4, 5]) {
      expect(byView['vsm-outer-2']?.has(id)).toBe(true);
      expect(byView['vsm-middle-1']?.has(id)).toBe(true);
      expect(byView['vsm-near-0']?.has(id)).toBe(true);
    }
    // Zero casters leak back into regularCasters.
    expect(plan.regularCasterCount).toBe(0);
    expect(plan.diagnostics.clusterInstanceCandidateCount).toBe(5);
    vsm.dispose();
    clusterController.dispose();
  });

  it('decouples u_draw.metaU.w for 0 B tail shrink / single-draw tail grow and hoists lb.isActive early-out in WGSL', () => {
    const { env, fix, input, vsm, clusterController } = makeControllerFixture(24);
    const writes = vi.spyOn(env.assets, 'writeBuffer');
    const prepareRegular = (count: number) => {
      writes.mockClear();
      const plan = vsm.prepareFrame({
        ...input,
        options: {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 128,
          clipmapLevels: 3,
        },
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
        clusterConfig: resolveClusterLodConfig(false),
      });
      if (!plan) throw new Error('Expected active VSM plan');
      const drawRanges = writes.mock.calls
        .filter(([id]) => id === plan.rasterDrawsBuffer)
        .map(([, offset, bytes]) => [offset, bytes.byteLength] as const);
      return { plan, drawRanges };
    };

    // Warm up to 24 regular draws, then shrink 24 -> 20 (0 B uploaded) and grow 20 -> 21 (256 B at offset 20*256).
    const warm = prepareRegular(24);
    expect(warm.plan.regularCasterCount).toBe(24);
    vsm.commitPreparedFrame();

    const shrink = prepareRegular(20);
    expect(shrink.plan.regularCasterCount).toBe(20);
    expect(shrink.drawRanges).toEqual([]);
    vsm.commitPreparedFrame();

    const grow = prepareRegular(21);
    expect(grow.plan.regularCasterCount).toBe(21);
    expect(grow.drawRanges).toEqual([[20 * 256, 256]]);
    const drawBuf = env.writes.get(grow.plan.rasterDrawsBuffer as BufferId);
    if (!drawBuf) throw new Error('Expected rasterDrawsBuffer bytes');
    const tailU32 = new Uint32Array(drawBuf.buffer, drawBuf.byteOffset + 20 * 256, 4);
    // Relative offset = casterIndex (20) * maxRasterWindows (128); VS adds regularCasterCount (21) * 5.
    expect(tailU32[3]).toBe(20 * 128);
    expect(grow.plan.regularCasterCount * 5 + (tailU32[3] ?? 0)).toBe(21 * 5 + 20 * 128);
    vsm.commitPreparedFrame();

    // Verify Part 2A WGSL hoist: lb.isActive early-out precedes s_clusters[cid] and atomicAdd(&s_win_counters[0], 1u).
    const cullWgsl = buildVsmCullClustersEmitWgsl();
    const visitStart = cullWgsl.indexOf('fn vsmVisitCluster(');
    const earlyOutIdx = cullWgsl.indexOf('if (lb.isActive == 0u && !attr_stats)', visitStart);
    const clusterReadIdx = cullWgsl.indexOf('let c = s_clusters[cid];', visitStart);
    const counterAtomicIdx = cullWgsl.indexOf('atomicAdd(&s_win_counters[0], 1u);', visitStart);
    expect(earlyOutIdx).toBeGreaterThan(visitStart);
    expect(earlyOutIdx).toBeLessThan(clusterReadIdx);
    expect(earlyOutIdx).toBeLessThan(counterAtomicIdx);

    // Verify Part 3 WGSL regular-window indexing across opaque, masked, and custom shadow VS.
    for (const wgsl of [
      buildVsmRasterOpaqueWgsl(false, false),
      buildVsmRasterOpaqueWgsl(false, true),
      buildVsmRasterMaskedWgsl(false),
      buildVsmRasterMaskedWgsl(true),
      buildVsmCustomMaskedAdapterWgsl({ skinned: false }),
      buildVsmCustomMaskedAdapterWgsl({ skinned: true }),
    ]) {
      expect(wgsl).toContain(
        's_regular_windows[u_vsm.counts_meta.y * 5u + u_draw.metaU.w + instance]',
      );
    }

    // Verify cluster raster VS keeps u_draw.metaU.w as positionOffsetWords (NOT shifted by counts_meta.y).
    const clusterWgsl = buildVsmRasterOpaqueWgsl(true, false);
    expect(clusterWgsl).toContain('let i = vertex * u_draw.metaU.y + u_draw.metaU.w;');
    expect(clusterWgsl).not.toContain('u_vsm.counts_meta.y * 5u');

    vsm.dispose();
    clusterController.dispose();
  });

  it('reuses clusterWindowIndicesBuffer across pairCap/drawCap growth when targetPoolWords is unchanged', () => {
    const { env, fix, input, vsm, clusterController } = makeControllerFixture(160);
    const createdByLabel = (label: string) =>
      createSpy.mock.calls.filter(([desc]) => desc.label === label).length;
    const createSpy = vi.spyOn(env.assets, 'createBuffer');
    const prepareClusterCount = (count: number) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        options: {
          enabled: true,
          firstLevelExtent: 48,
          clipmapLevels: 3,
          maxPhysicalPages: 1024,
          maxRasterWindows: 128,
        },
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
        clusterConfig: resolveClusterLodConfig({ maxShadowInstances: 256 }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected active VSM plan');
      vsm.commitPreparedFrame();
      return plan;
    };

    // Frame 1: 40 instances * 3 levels = 120 cluster draws -> already saturates 32 MiB index pool cap.
    const f1 = prepareClusterCount(40);
    expect(env.liveBuffers.get(f1.clusterWindowIndicesBuffer)?.size).toBe(33_554_432);
    expect(createdByLabel('vsm.cluster-win-indices')).toBe(1);

    // Frame 2: grow to 160 instances * 3 levels = 480 draws -> pairCap & drawCap grow,
    // yet targetPoolWords stays clamped at 32 MiB, so clusterWindowIndicesBuffer MUST be reused!
    createSpy.mockClear();
    const f2 = prepareClusterCount(160);
    expect(f2.clusterWindowIndicesBuffer).toBe(f1.clusterWindowIndicesBuffer);
    expect(createdByLabel('vsm.cluster-win-indices')).toBe(0);
    expect(f2.clusterWindowCountersBuffer).not.toBe(f1.clusterWindowCountersBuffer);
    expect(f2.clusterIndirectArgsBuffer).not.toBe(f1.clusterIndirectArgsBuffer);
    expect(env.destroyed).not.toContain(f1.clusterWindowIndicesBuffer);
    expect(env.destroyed).toContain(f1.clusterWindowCountersBuffer);
    expect(env.destroyed).toContain(f1.clusterIndirectArgsBuffer);

    vsm.dispose();
    clusterController.dispose();
    expect(env.liveBuffers.size).toBe(0);
  });

  it('retains casterUpload/drawUpload prefix-diffing across cluster-only growth and preserves submitted reused buffers on OOM rollback and abort', async () => {
    const { env, fix, input, vsm, clusterController } = makeControllerFixture(160);
    const baseMesh = fix.meshesById.get(10 as MeshId);
    if (!baseMesh) throw new Error('Missing base mesh');
    const regularMeshId = 11 as MeshId;
    fix.meshesById.set(regularMeshId, { ...baseMesh, meshId: regularMeshId });
    // Rows 0..9 (ids 1..10) are stationary regular casters; rows 10..159 (ids 11..160) are cluster casters.
    for (let id = 1; id <= 10; id++) {
      const obj = fix.objects.get(id);
      if (obj) fix.objects.set(id, { ...obj, meshId: regularMeshId });
    }
    const completions: (() => void)[] = [];
    env.kernel.onSubmittedWorkDone = () => new Promise<void>((done) => completions.push(done));
    const writes = vi.spyOn(env.assets, 'writeBuffer');
    const prepareCount = (count: number) => {
      writes.mockClear();
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        options: {
          enabled: true,
          firstLevelExtent: 48,
          clipmapLevels: 3,
          maxPhysicalPages: 1024,
          maxRasterWindows: 128,
        },
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
        clusterConfig: resolveClusterLodConfig({ maxShadowInstances: 256 }),
      });
      clusterController.endFrame();
      return plan;
    };

    // Frame 1: 10 regular casters + 40 cluster instances (120 cluster draws -> 32 MiB index pool cap).
    // rasterDrawCap = 256 (next pow2 >= 130), regularCap = 16, clusterDrawCap = 128.
    const f1 = prepareCount(50);
    if (!f1) throw new Error('Expected initial plan');
    expect(f1.regularCasterCount).toBe(10);
    vsm.commitPreparedFrame();

    // Frame 2: grow to 10 regular + 50 cluster instances (150 cluster draws <= 256 rasterDrawCap):
    // countersBuf & indirectBuf grow, while regularCastersBuffer, rasterDrawsBuffer, and
    // clusterWindowIndicesBuffer are ALL reused -> regularCastersBuffer MUST write 0 B,
    // and rasterDrawsBuffer MUST skip the unchanged 10 regular + 40 outer cluster draw prefix!
    const f2 = prepareCount(60);
    if (!f2) throw new Error('Expected grown plan');
    expect(f2.regularCastersBuffer).toBe(f1.regularCastersBuffer);
    expect(f2.rasterDrawsBuffer).toBe(f1.rasterDrawsBuffer);
    expect(f2.clusterWindowIndicesBuffer).toBe(f1.clusterWindowIndicesBuffer);
    expect(f2.clusterWindowCountersBuffer).not.toBe(f1.clusterWindowCountersBuffer);
    expect(f2.clusterIndirectArgsBuffer).not.toBe(f1.clusterIndirectArgsBuffer);
    const regWrites = writes.mock.calls.filter(([id]) => id === f2.regularCastersBuffer);
    const drawWrites = writes.mock.calls.filter(([id]) => id === f2.rasterDrawsBuffer);
    expect(regWrites).toHaveLength(0);
    expect(drawWrites).toHaveLength(1);
    expect(drawWrites[0]?.[1]).toBe((10 + 40) * 256);

    // Abort Frame 2 before submit, then disable VSM: reused submitted buffers (reg, dr, indicesBuf)
    // MUST stay live waiting for onSubmittedWorkDone, while unsubmitted new counters/indirect are destroyed!
    vsm.discardPreparedFrame();
    vsm.prepareFrame({ ...input, options: { enabled: false } });
    expect(env.liveBuffers.has(f1.regularCastersBuffer)).toBe(true);
    expect(env.liveBuffers.has(f1.rasterDrawsBuffer)).toBe(true);
    expect(env.liveBuffers.has(f1.clusterWindowIndicesBuffer)).toBe(true);
    expect(env.liveBuffers.has(f2.clusterWindowCountersBuffer)).toBe(false);
    expect(env.liveBuffers.has(f2.clusterIndirectArgsBuffer)).toBe(false);
    for (const done of completions.splice(0)) done();
    await Promise.resolve();
    expect(vsm.hasRetainedState()).toBe(false);
    expect(env.liveBuffers.has(f1.regularCastersBuffer)).toBe(false);
    expect(env.liveBuffers.has(f1.rasterDrawsBuffer)).toBe(false);
    expect(env.liveBuffers.has(f1.clusterWindowIndicesBuffer)).toBe(false);
    expect(env.liveBuffers.has(f1.depthPoolBuffer)).toBe(false);

    // OOM rollback inside ensureClusterWorkSlice: fail createBuffer for vsm.cluster-indirect-args
    // after vsm.cluster-win-counters succeeds, while reusing indicesBuf, reg, and dr.
    const w1 = prepareCount(50);
    if (!w1) throw new Error('Expected warm plan');
    vsm.commitPreparedFrame();
    const origCreate = env.assets.createBuffer;
    let allocatedCountersId = 0 as BufferId;
    env.assets.createBuffer = (desc) => {
      if (desc.label === 'vsm.cluster-indirect-args') {
        return {
          ok: false as const,
          error: {
            kind: 'kernel-backend-failed' as const,
            code: 'kernel-backend-runtime-error' as const,
            operation: 'createBuffer',
            expected: 'buffer',
            actual: 'oom',
          },
        };
      }
      const res = origCreate(desc);
      if (res.ok && desc.label === 'vsm.cluster-win-counters') allocatedCountersId = res.value;
      return res;
    };
    expect(prepareCount(90)).toBeUndefined();
    env.assets.createBuffer = origCreate;
    expect(allocatedCountersId).toBeGreaterThan(0);
    // Newly created counters buffer rolled back immediately; reused submitted buffers remain intact!
    expect(env.liveBuffers.has(allocatedCountersId)).toBe(false);
    expect(env.liveBuffers.has(w1.clusterWindowIndicesBuffer)).toBe(true);
    expect(env.liveBuffers.has(w1.clusterWindowCountersBuffer)).toBe(true);
    expect(env.liveBuffers.has(w1.clusterIndirectArgsBuffer)).toBe(true);
    expect(env.liveBuffers.has(w1.regularCastersBuffer)).toBe(true);
    expect(env.liveBuffers.has(w1.rasterDrawsBuffer)).toBe(true);

    vsm.dispose();
    clusterController.dispose();
    expect(env.liveBuffers.size).toBe(0);
  });

  it('rounds orthographicCutOnly selectParamsBuffer capacity to power-of-2 >= 64 with zero reallocs across oscillations', () => {
    const { env, fix, input, vsm, clusterController } = makeControllerFixture(120);
    const createSpy = vi.spyOn(env.assets, 'createBuffer');
    const selectBufCreates = () =>
      createSpy.mock.calls.filter(([desc]) => desc.label?.startsWith('cluster-lod.batch-select.'));
    const runCount = (count: number) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
        clusterConfig: resolveClusterLodConfig({ maxShadowInstances: 256 }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected active VSM plan');
      vsm.commitPreparedFrame();
      return plan;
    };

    // Cold frame with 5 instances allocates 64-slot (8 KiB) selectParamsBuffer per view.
    const f1 = runCount(5);
    const initialSelectBuffers = f1.clusterViews.map((v) => v.dispatches[0]?.selectParamsBuffer);
    expect(initialSelectBuffers).toHaveLength(3);
    for (const id of initialSelectBuffers) {
      expect(env.liveBuffers.get(id ?? 0)?.size).toBe(64 * 128);
    }

    // Oscillating 1..64 instances must cause ZERO selectParamsBuffer reallocations.
    createSpy.mockClear();
    for (const count of [1, 12, 31, 48, 64, 17, 63, 64]) {
      const next = runCount(count);
      expect(next.clusterViews.map((v) => v.dispatches[0]?.selectParamsBuffer)).toEqual(
        initialSelectBuffers,
      );
    }
    expect(selectBufCreates()).toHaveLength(0);

    // Growing past 64 (e.g. 70 -> 120) allocates once at 128 slots and stays zero-alloc across 65..120.
    const fGrow = runCount(70);
    const grownSelectBuffers = fGrow.clusterViews.map((v) => v.dispatches[0]?.selectParamsBuffer);
    expect(selectBufCreates()).toHaveLength(3);
    for (const id of grownSelectBuffers) {
      expect(env.liveBuffers.get(id ?? 0)?.size).toBe(128 * 128);
    }
    createSpy.mockClear();
    for (const count of [85, 110, 120, 40, 119]) {
      const next = runCount(count);
      expect(next.clusterViews.map((v) => v.dispatches[0]?.selectParamsBuffer)).toEqual(
        grownSelectBuffers,
      );
    }
    expect(selectBufCreates()).toHaveLength(0);

    vsm.dispose();
    clusterController.dispose();
  });

  it('uses shadowBoundsWorld with offset 0 in level XY filtering and cluster admission invalidation', () => {
    const proj = computeNearLayerVsmProjection(
      {
        lightDir: [-0.2, -0.9, -0.35],
        cameraPos: [0, 5, 10],
        cameraForward: [0, 0, -1],
        firstLevelExtent: 48,
        clipmapLevels: 3,
        shadowDistance: 120,
      },
      createVsmRetainedProjectionState(),
    );
    const packedWorlds = new Float32Array(32);
    packedWorlds.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 777, 0, 0, 1], 16);
    const shadowBoundsWorld = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]);
    const obj: DirectRowIndirectObjectInfo = {
      objectId: 1,
      meshId: 10 as MeshId,
      materialId: 1 as never,
      world: packedWorlds,
      offset: 16,
      shadowBoundsWorld,
      localBoundsMin: [-0.5, -0.5, -0.5],
      localBoundsMax: [0.5, 0.5, 0.5],
      objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
      queue: 2000,
      skinSlot: 1,
      skinned: true,
    };

    const nearVp = proj.levels[0]?.lightVp;
    if (!nearVp) throw new Error('expected near level VP');
    expect(vsmObjectIntersectsLevelXy(obj, nearVp)).toBe(true);
    expect(vsmObjectIntersectsLevelXy({ ...obj, shadowBoundsWorld: undefined }, nearVp)).toBe(
      false,
    );

    const emitted: { min: number[]; max: number[] }[] = [];
    const runDiff = (resolved: DirectRowIndirectObjectInfo) =>
      diffVsmClusterAdmission({
        previous: {
          enabled: true,
          target: 16,
          maxShadowInstances: 256,
          admitted: new Map([[1, 1]]),
          inFrustum: new Map([[1, 1]]),
        },
        next: {
          enabled: true,
          target: 16,
          maxShadowInstances: 256,
          admitted: new Map(),
          inFrustum: new Map([[1, 1]]),
        },
        proj,
        resolveObject: (id) => (id === 1 ? resolved : undefined),
        isClusterAssetEligible: () => true,
        addBounds: (_p, _levels, min, max) => {
          emitted.push({ min: [...min], max: [...max] });
          return true;
        },
      });

    expect(runDiff(obj)).toBe(false);
    expect(emitted[0]).toEqual({ min: [1.5, -0.5, -0.5], max: [2.5, 0.5, 0.5] });

    emitted.length = 0;
    expect(runDiff({ ...obj, shadowBoundsWorld: undefined })).toBe(false);
    expect(emitted[0]).toEqual({ min: [776.5, -0.5, -0.5], max: [777.5, 0.5, 0.5] });
  });
});
